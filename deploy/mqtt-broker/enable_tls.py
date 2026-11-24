"""Run on the Ubuntu Docker host, after staging the public certificate and CA."""
import fcntl
import http.client
import json
import os
from pathlib import Path
import socket
import ssl
import subprocess
import sys
import time
import urllib.request

IP = "47.93.132.27"
NAME = "tjgd-emqx"
OLD = NAME + "-before-ip-tls"
NEXT = NAME + "-ip-tls-next"
TLS = Path("/opt/mqtt-broker/tls-ip47")
MOUNT = "/opt/emqx/etc/certs/tjgd-ip"
LABEL = "tjgd.mqtt.ip-tls"
DOCKER = "/var/run/docker.sock"


def docker(*args):
    return subprocess.check_output(["docker", *args], text=True).strip()


def names():
    return set(docker("ps", "-a", "--format", "{{.Names}}").splitlines())


def info(name):
    return json.loads(docker("inspect", name))[0]


def handshake():
    ctx = ssl.create_default_context(cafile=str(TLS / "ca.crt"))
    with socket.create_connection(("127.0.0.1", 8883), timeout=3) as raw:
        with ctx.wrap_socket(raw, server_hostname=IP) as sock:
            return sock.version()


def check_ready():
    with urllib.request.urlopen("http://127.0.0.1:18083/", timeout=3) as reply:
        if reply.status != 200:
            raise RuntimeError("Dashboard check failed")
    return handshake()


def create_candidate(meta):
    # Clone actual container creation settings in memory. They contain credentials.
    config = meta["Config"].copy()
    host = meta["HostConfig"].copy()
    config["Image"] = meta["Image"]
    host["PortBindings"]["8883/tcp"] = [{"HostIp": "0.0.0.0", "HostPort": "8883"}]
    config.setdefault("ExposedPorts", {})["8883/tcp"] = {}
    host["Binds"] = [*host["Binds"], str(TLS) + ":" + MOUNT + ":ro"]
    prefix = "EMQX_LISTENERS__SSL__DEFAULT__"
    overrides = {prefix + "ENABLE": "true", prefix + "BIND": "8883",
                 prefix + "SSL_OPTIONS__CERTFILE": MOUNT + "/server.crt",
                 prefix + "SSL_OPTIONS__KEYFILE": MOUNT + "/server.key",
                 prefix + "SSL_OPTIONS__CACERTFILE": MOUNT + "/ca.crt",
                 prefix + "SSL_OPTIONS__VERIFY": "verify_none",
                 prefix + "SSL_OPTIONS__FAIL_IF_NO_PEER_CERT": "false"}
    config["Env"] = [v for v in config["Env"] if v.split("=", 1)[0] not in overrides]
    config["Env"].extend(k + "=" + v for k, v in overrides.items())
    config["Labels"] = {**(config.get("Labels") or {}), LABEL: IP}
    config["HostConfig"] = host
    api = docker("version", "--format", "{{.Server.APIVersion}}")
    conn = http.client.HTTPConnection("localhost", timeout=25)
    with socket.socket(socket.AF_UNIX) as sock:
        sock.connect(DOCKER)
        conn.sock = sock
        conn.request("POST", "/v" + api + "/containers/create?name=" + NEXT,
                     json.dumps(config), {"Content-Type": "application/json"})
        response = conn.getresponse()
        result = json.loads(response.read())
        if response.status != 201:
            raise RuntimeError("Docker create: " + str(result.get("message", response.status)))
        return result["Id"]


def main(stage):
    meta = info(NAME)
    if (meta["Config"]["Labels"] or {}).get(LABEL) == IP:
        print("Existing TLS deployment:", check_ready(), flush=True)
        return
    if not meta["State"]["Running"] or names().intersection({OLD, NEXT}):
        raise RuntimeError("Current container is stopped or an earlier migration needs review.")
    host = meta["HostConfig"]
    ports = host["PortBindings"] or {}
    if (host["NetworkMode"] not in ("bridge", "default")
            or host.get("AutoRemove") or host["RestartPolicy"]["Name"] != "unless-stopped"
            or {m["Destination"]: m["Type"] for m in meta["Mounts"]}
            != {"/opt/emqx/data": "bind", "/opt/emqx/log": "bind"}
            or {p: [(x["HostIp"], x["HostPort"]) for x in addr] for p, addr in ports.items()}
            != {p + "/tcp": [("127.0.0.1", p)] for p in ("1883", "18083")}
            or "EMQX_SECURITY_PROFILE=hardened" not in meta["Config"]["Env"]):
        raise RuntimeError("Container settings differ from the confirmed baseline. Original preserved.")
    with socket.socket() as probe:
        probe.bind(("0.0.0.0", 8883))
    for filename in ("server.crt", "ca.crt"):
        subprocess.run(["install", "-m", "0644", str(stage / filename), str(TLS / filename)], check=True)
    subprocess.run(["openssl", "verify", "-CAfile", str(TLS / "ca.crt"), "-purpose", "sslserver",
                    "-verify_ip", IP, str(TLS / "server.crt")], check=True)
    keypub = subprocess.check_output(["openssl", "pkey", "-in", str(TLS / "server.key"), "-pubout"])
    certpub = subprocess.check_output(["openssl", "x509", "-in", str(TLS / "server.crt"), "-pubkey", "-noout"])
    if keypub != certpub:
        raise RuntimeError("The staged certificate and the host private key differ.")
    candidate = create_candidate(meta)
    old_id = meta["Id"]
    try:
        docker("stop", "-t", "30", old_id)
        docker("rename", old_id, OLD)
        docker("rename", candidate, NAME)
        docker("start", candidate)
        deadline = time.monotonic() + 100
        while time.monotonic() < deadline:
            try:
                protocol = check_ready()
                print("OK: dashboard and IP-verified TLS on TCP 8883:", protocol, flush=True)
                print("Stopped rollback container:", OLD, flush=True)
                return
            except (OSError, RuntimeError):
                time.sleep(2)
        raise RuntimeError("TLS or dashboard readiness timed out")
    except BaseException:
        print("Switch failed; restoring original container.", file=sys.stderr, flush=True)
        if info(candidate)["State"]["Running"]:
            docker("stop", "-t", "20", candidate)
        if info(candidate)["Name"] == "/" + NAME:
            docker("rename", candidate, NEXT)
        if info(old_id)["Name"] != "/" + NAME:
            docker("rename", old_id, NAME)
        docker("start", old_id)
        raise



if __name__ == "__main__":
    with open("/opt/mqtt-broker/.tls-deployment.lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        main(Path(sys.argv[1]))
