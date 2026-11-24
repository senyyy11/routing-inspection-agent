"""TJGD MQTT 5.0 IP TLS provisioning; run with the project owner's Windows Python."""
from datetime import datetime, timedelta, timezone
import getpass
import io
from ipaddress import IPv4Address
from pathlib import Path
import socket
import ssl
import subprocess
import sys
import tarfile

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID
import win32crypt

IP = "47.93.132.27"
HERE = Path(__file__).resolve().parent
CA = HERE / "tjgd-mqtt-ca.crt"
VAULT = Path.home() / "AppData/Local/TJGD/mqtt-pki/47.93.132.27"
KEY = VAULT / "ca-key.dpapi"
AGENT = Path("E:/tjgd-agent/agent")
SSH = ["ssh", "-o", "StrictHostKeyChecking=yes", "-o", "ServerAliveInterval=20",
       "-o", "ConnectTimeout=12", "root@" + IP]
TLS_DIR = "/opt/mqtt-broker/tls-ip47"
ENC = serialization.Encoding.PEM


def init_ca():
    if CA.exists() or KEY.exists():
        if not (CA.exists() and KEY.exists()):
            sys.exit("CA files are incomplete. Restore the existing CA files before continuing.")
        load_ca()
        return
    VAULT.mkdir(parents=True, exist_ok=True)
    now = datetime.now(timezone.utc)
    key = rsa.generate_private_key(public_exponent=65537, key_size=3072)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "TJGD MQTT Gateway Root CA")])
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name)
            .public_key(key.public_key()).serial_number(x509.random_serial_number())
            .not_valid_before(now - timedelta(minutes=10)).not_valid_after(now + timedelta(days=1825))
            .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
            .add_extension(x509.KeyUsage(False, False, False, False, False, True, True, False, False), True)
            .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), False)
            .sign(key, hashes.SHA256()))
    raw = key.private_bytes(ENC, serialization.PrivateFormat.PKCS8, serialization.NoEncryption())
    with KEY.open("xb") as out:
        out.write(win32crypt.CryptProtectData(raw, "TJGD MQTT CA", None, None, None, 1))
    with CA.open("xb") as out:
        out.write(cert.public_bytes(ENC))
    load_ca()


def load_ca():
    cert = x509.load_pem_x509_certificate(CA.read_bytes())
    raw = win32crypt.CryptUnprotectData(KEY.read_bytes(), None, None, None, 1)[1]
    key = serialization.load_pem_private_key(raw, password=None)
    if cert.public_key().public_numbers() != key.public_key().public_numbers():
        sys.exit("CA key mismatch.")
    return cert, key


def sign_csr(csr_pem):
    ca, key = load_ca()
    csr = x509.load_pem_x509_csr(csr_pem)
    if not csr.is_signature_valid or not isinstance(csr.public_key(), rsa.RSAPublicKey) or csr.public_key().key_size < 2048:
        sys.exit("Invalid server CSR.")
    now = datetime.now(timezone.utc)
    return (x509.CertificateBuilder().subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, IP)]))
            .issuer_name(ca.subject).public_key(csr.public_key()).serial_number(x509.random_serial_number())
            .not_valid_before(now - timedelta(minutes=10))
            .not_valid_after(min(now + timedelta(days=365), ca.not_valid_after_utc))
            .add_extension(x509.BasicConstraints(ca=False, path_length=None), True)
            .add_extension(x509.SubjectAlternativeName([x509.IPAddress(IPv4Address(IP))]), False)
            .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), False)
            .add_extension(x509.KeyUsage(True, False, True, False, False, False, False, False, False), True)
            .add_extension(x509.AuthorityKeyIdentifier.from_issuer_public_key(key.public_key()), False)
            .sign(key, hashes.SHA256()).public_bytes(ENC))


def deploy():
    init_ca()
    print("This switches only tjgd-emqx (brief interruption) and publishes TCP 8883.")
    print("Keep ECS inbound 8883 closed until the server check passes. Original container kept for rollback.")
    if input("Type DEPLOY to continue: ").strip() != "DEPLOY":
        return
    # Generate the leaf key on the ECS; only a public CSR leaves the server.
    request = f"""set -eu
umask 077
d={TLS_DIR}
install -d -m 0750 -o root -g 1000 "$d"
exec 9>"$d/.key-lock"
flock -x 9
if [ ! -f "$d/server.key" ]; then
  tmp=$(mktemp "$d/.key-XXXXXX")
  openssl genrsa -out "$tmp" 3072
  chown root:1000 "$tmp"
  chmod 0640 "$tmp"
  mv "$tmp" "$d/server.key"
fi
openssl req -new -sha256 -key "$d/server.key" -subj "/CN={IP}" """
    csr = subprocess.check_output([*SSH, "bash -s"], input=request.encode("ascii"))
    certificate = sign_csr(csr)
    buffer = io.BytesIO()
    files = {"enable_tls.py": (HERE / "enable_tls.py").read_bytes(), "ca.crt": CA.read_bytes(),
             "server.crt": certificate}
    with tarfile.open(fileobj=buffer, mode="w") as archive:
        for name, content in files.items():
            entry = tarfile.TarInfo(name)
            entry.size = len(content)
            entry.mode = 0o600
            archive.addfile(entry, io.BytesIO(content))
    remote = ("set -eu; umask 077; d=$(mktemp -d /opt/mqtt-broker/.tls-stage-XXXXXX); "
              "tar -xf - -C \"$d\"; "
              "systemd-run --quiet --wait --pipe /usr/bin/python3 \"$d/enable_tls.py\" \"$d\"")
    subprocess.run([*SSH, remote], input=buffer.getvalue(), check=True)
    print("Server step passed. Open ECS inbound TCP 8883 for the test client, then run verify.")


MQTT_TEST = """
const fs = require('node:fs');
const mqtt = require('mqtt');
const {randomUUID} = require('node:crypto');
const {checkServerIdentity} = require('node:tls');
const ip = '47.93.132.27', topic = 'tjgd/test/ping', message = 'tls-' + randomUUID();
const opts = {protocolVersion:5, username:'broker-test', password:fs.readFileSync(0, 'utf8'),
  ca:fs.readFileSync(process.argv[1]), rejectUnauthorized:true, checkServerIdentity:(_,cert)=>checkServerIdentity(ip,cert),
  connectTimeout:8000, reconnectPeriod:0};
const timeout = setTimeout(()=>{console.error('MQTT test timed out');process.exit(1)}, 18000);
(async()=>{
  const url = 'mqtts://' + ip + ':8883';
  const sub = await mqtt.connectAsync(url,opts);
  let pub;
  try {
    const grants = await sub.subscribeAsync(topic,{qos:1});
    if (!grants.length || grants[0].qos > 2) throw Error('Subscription rejected');
    const received = new Promise((resolve,reject)=>{
      sub.on('error', reject);
      sub.on('message', (t,p,packet)=>{if(t===topic && !packet.retain && p.toString()===message) resolve()});
    });
    pub = await mqtt.connectAsync(url,opts);
    await Promise.all([received,pub.publishAsync(topic,message,{qos:1,retain:false})]);
    console.log('PASS: public MQTT 5.0 / TLS / IP verification / authenticated publish and subscribe');
  } finally {sub.end(true);if(pub) pub.end(true)}
})().catch(e=>{console.error(e.message);process.exitCode=1}).finally(()=>clearTimeout(timeout));
"""


def verify():
    context = ssl.create_default_context(cafile=str(CA))
    with socket.create_connection((IP, 8883), timeout=8) as raw:
        with context.wrap_socket(raw, server_hostname=IP) as conn:
            print("Verified server chain and IP:", conn.version())
    password = getpass.getpass("MQTT broker-test password (hidden): ")
    subprocess.run(["node", "-e", MQTT_TEST, str(CA)], cwd=AGENT,
                   input=password.encode("utf-8"), check=True)


if __name__ == "__main__":
    action = sys.argv[1] if len(sys.argv) == 2 else ""
    if action == "init":
        init_ca()
        print("CA SHA256:", x509.load_pem_x509_certificate(CA.read_bytes()).fingerprint(hashes.SHA256()).hex())
    elif action == "deploy":
        deploy()
    elif action == "verify":
        verify()
    else:
        sys.exit("Usage: deploy.py init|deploy|verify")
