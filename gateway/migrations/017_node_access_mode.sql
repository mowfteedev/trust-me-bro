-- Two worker access modes at enrollment: MONITOR_ONLY and REMOTE_MANAGE.
SET lock_timeout = '2s';
SET statement_timeout = '10s';

-- 1. Existing nodes default to REMOTE_MANAGE to preserve current SSH capability.
ALTER TABLE public.nodes
    ADD COLUMN IF NOT EXISTS access_mode VARCHAR(20) NOT NULL DEFAULT 'REMOTE_MANAGE'
    CHECK (access_mode IN ('MONITOR_ONLY', 'REMOTE_MANAGE'));

ALTER TABLE public.nodes
    DROP CONSTRAINT IF EXISTS ck_nodes_monitor_only_no_ssh;
ALTER TABLE public.nodes
    ADD CONSTRAINT ck_nodes_monitor_only_no_ssh
    CHECK (access_mode = 'REMOTE_MANAGE' OR (ssh_username IS NULL AND host_key_fingerprint IS NULL));

-- 2. Existing invitations default to REMOTE_MANAGE; MONITOR_ONLY omits ssh_username.
ALTER TABLE public.worker_enrollments
    ADD COLUMN IF NOT EXISTS access_mode VARCHAR(20) NOT NULL DEFAULT 'REMOTE_MANAGE'
    CHECK (access_mode IN ('MONITOR_ONLY', 'REMOTE_MANAGE'));

ALTER TABLE public.worker_enrollments
    ALTER COLUMN ssh_username DROP NOT NULL;

ALTER TABLE public.worker_enrollments
    DROP CONSTRAINT IF EXISTS ck_worker_enrollments_access_mode_ssh;
ALTER TABLE public.worker_enrollments
    ADD CONSTRAINT ck_worker_enrollments_access_mode_ssh
    CHECK (
        (access_mode = 'REMOTE_MANAGE' AND ssh_username IS NOT NULL)
        OR (access_mode = 'MONITOR_ONLY' AND ssh_username IS NULL)
    );

-- 3. Mode-aware 9-argument enrollment claim (no DEFAULT so overload stays unambiguous).
DROP FUNCTION IF EXISTS public.claim_worker_enrollment(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT);

CREATE FUNCTION public.claim_worker_enrollment(
    p_id UUID,
    p_invite_hash TEXT,
    p_gateway_id TEXT,
    p_claim_hash TEXT,
    p_node_token_hash TEXT,
    p_token_prefix TEXT,
    p_host_fingerprint TEXT,
    p_wireguard_key TEXT,
    p_requested_access_mode TEXT
) RETURNS TABLE (
    node_id UUID,
    node_name TEXT,
    node_ip TEXT,
    node_type TEXT,
    worker_os TEXT,
    access_mode TEXT,
    ssh_username TEXT,
    wireguard_public_key TEXT,
    node_status TEXT,
    last_seen TIMESTAMPTZ,
    host_key_fingerprint TEXT
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    invitation public.worker_enrollments%ROWTYPE;
    registered public.nodes%ROWTYPE;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtext('zt-node-registration'));

    SELECT e.* INTO invitation FROM public.worker_enrollments e
      WHERE e.id = p_id AND e.token_hash = p_invite_hash AND e.gateway_id = p_gateway_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'ENROLLMENT_INVALID'; END IF;
    IF invitation.revoked_at IS NOT NULL THEN RAISE EXCEPTION 'ENROLLMENT_GONE'; END IF;

    IF p_claim_hash IS NULL OR p_claim_hash !~ '^[0-9a-f]{64}$'
      OR p_node_token_hash IS NULL OR p_node_token_hash !~ '^[0-9a-f]{64}$'
      OR p_token_prefix IS NULL OR p_token_prefix !~ '^[A-Za-z0-9_-]{8}$'
      OR p_wireguard_key IS NULL OR p_wireguard_key !~ '^[A-Za-z0-9+/]{43}=$'
      OR p_requested_access_mode IS NULL OR p_requested_access_mode NOT IN ('MONITOR_ONLY', 'REMOTE_MANAGE') THEN
      RAISE EXCEPTION 'ENROLLMENT_BAD_INPUT';
    END IF;

    -- Gateway decides mode from the stored invitation; client cannot override or contradict it.
    IF p_requested_access_mode <> invitation.access_mode THEN
      RAISE EXCEPTION 'ENROLLMENT_MODE_MISMATCH';
    END IF;

    IF invitation.access_mode = 'MONITOR_ONLY' THEN
      IF p_host_fingerprint IS NOT NULL THEN
        RAISE EXCEPTION 'ENROLLMENT_MODE_MISMATCH';
      END IF;
    ELSE
      IF p_host_fingerprint IS NULL OR p_host_fingerprint !~ '^SHA256:[A-Za-z0-9+/]{43}$' THEN
        RAISE EXCEPTION 'ENROLLMENT_BAD_INPUT';
      END IF;
    END IF;

    IF invitation.consumed_at IS NOT NULL THEN
      SELECT n.* INTO registered FROM public.nodes n WHERE n.id = invitation.node_id FOR UPDATE;
      IF NOT FOUND OR registered.is_token_revoked OR registered.token_hash <> p_node_token_hash
        OR registered.access_mode <> invitation.access_mode
        OR registered.host_key_fingerprint IS DISTINCT FROM p_host_fingerprint
        OR registered.name <> invitation.node_name OR registered.ip_address <> invitation.node_ip
        OR registered.node_type <> invitation.node_type OR registered.ssh_username IS DISTINCT FROM invitation.ssh_username
        OR invitation.claim_hash <> p_claim_hash OR invitation.wireguard_public_key <> p_wireguard_key THEN
        RAISE EXCEPTION 'ENROLLMENT_CONFLICT';
      END IF;
    ELSE
      IF invitation.expires_at <= clock_timestamp() THEN RAISE EXCEPTION 'ENROLLMENT_GONE'; END IF;
      IF EXISTS (SELECT 1 FROM public.nodes n WHERE (n.name = invitation.node_name OR n.ip_address = invitation.node_ip)
          AND n.lifecycle_state IN ('ACTIVE', 'RETIRING'))
        OR EXISTS (SELECT 1 FROM public.nodes n WHERE n.token_hash = p_node_token_hash)
        OR EXISTS (SELECT 1 FROM public.worker_enrollments e WHERE e.wireguard_public_key = p_wireguard_key) THEN
        RAISE EXCEPTION 'ENROLLMENT_CONFLICT';
      END IF;

      INSERT INTO public.nodes(
          name, ip_address, node_type, access_mode, token_hash, token_prefix,
          host_key_fingerprint, ssh_username, status, lifecycle_state
      ) VALUES (
          invitation.node_name, invitation.node_ip, invitation.node_type, invitation.access_mode,
          p_node_token_hash, p_token_prefix, p_host_fingerprint, invitation.ssh_username,
          'OFFLINE', 'ACTIVE'
      ) RETURNING * INTO registered;

      UPDATE public.worker_enrollments e
        SET consumed_at = clock_timestamp(),
            claim_hash = p_claim_hash,
            wireguard_public_key = p_wireguard_key,
            node_id = registered.id
        WHERE e.id = invitation.id;
      invitation.wireguard_public_key := p_wireguard_key;

      INSERT INTO public.audit_logs(node_id, action, target, details)
        VALUES(registered.id, 'WORKER_ENROLLED', registered.name,
          jsonb_build_object(
            'node_type', invitation.node_type,
            'worker_os', invitation.worker_os,
            'access_mode', invitation.access_mode
          ));
    END IF;

    RETURN QUERY SELECT
      registered.id,
      registered.name::text,
      host(registered.ip_address),
      registered.node_type::text,
      invitation.worker_os,
      registered.access_mode::text,
      registered.ssh_username::text,
      invitation.wireguard_public_key,
      registered.status::text,
      registered.last_seen,
      registered.host_key_fingerprint::text;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_worker_enrollment(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, zt_maintenance;
GRANT EXECUTE ON FUNCTION public.claim_worker_enrollment(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) TO zt_app;

-- 4. Preserve exact 8-argument v1 function signature and 10-column return shape for legacy callers.
CREATE OR REPLACE FUNCTION public.claim_worker_enrollment(
    p_id UUID,
    p_invite_hash TEXT,
    p_gateway_id TEXT,
    p_claim_hash TEXT,
    p_node_token_hash TEXT,
    p_token_prefix TEXT,
    p_host_fingerprint TEXT,
    p_wireguard_key TEXT
) RETURNS TABLE (
    node_id UUID,
    node_name TEXT,
    node_ip TEXT,
    node_type TEXT,
    worker_os TEXT,
    ssh_username TEXT,
    wireguard_public_key TEXT,
    node_status TEXT,
    last_seen TIMESTAMPTZ,
    host_key_fingerprint TEXT
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    invitation public.worker_enrollments%ROWTYPE;
    v_node RECORD;
BEGIN
    SELECT e.* INTO invitation FROM public.worker_enrollments e
      WHERE e.id = p_id AND e.token_hash = p_invite_hash AND e.gateway_id = p_gateway_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'ENROLLMENT_INVALID'; END IF;
    IF invitation.access_mode <> 'REMOTE_MANAGE' THEN
      RAISE EXCEPTION 'ENROLLMENT_MODE_MISMATCH';
    END IF;

    SELECT * INTO v_node FROM public.claim_worker_enrollment(
      p_id, p_invite_hash, p_gateway_id, p_claim_hash,
      p_node_token_hash, p_token_prefix, p_host_fingerprint, p_wireguard_key,
      'REMOTE_MANAGE'::text
    );

    RETURN QUERY SELECT
      v_node.node_id,
      v_node.node_name,
      v_node.node_ip,
      v_node.node_type,
      v_node.worker_os,
      v_node.ssh_username,
      v_node.wireguard_public_key,
      v_node.node_status,
      v_node.last_seen,
      v_node.host_key_fingerprint;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_worker_enrollment(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, zt_maintenance;
GRANT EXECUTE ON FUNCTION public.claim_worker_enrollment(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) TO zt_app;

RESET lock_timeout;
RESET statement_timeout;
