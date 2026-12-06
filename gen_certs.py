#!/usr/bin/env python3
"""
Generate isolated Root CA, TLS Leaf Cert (iOS/macOS compliant <=365d),
and iOS .mobileconfig profiles for YT-Premium-Local-DNS.
"""
import base64
import datetime
import ipaddress
import json
import sys
import uuid
from pathlib import Path

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

BASE_DIR = Path(__file__).resolve().parent
CONFIG_PATH = BASE_DIR / "config.json"
CERTS_DIR = BASE_DIR / "certs"
PROFILES_DIR = BASE_DIR / "profiles"


def load_config() -> dict:
    with CONFIG_PATH.open("r", encoding="utf-8") as f:
        return json.load(f)


def generate_ca() -> tuple[rsa.RSAPrivateKey, x509.Certificate]:
    ca_key_path = CERTS_DIR / "ca.key"
    ca_crt_path = CERTS_DIR / "ca.crt"

    if ca_key_path.exists() and ca_crt_path.exists() and "--force-ca" not in sys.argv:
        ca_key = serialization.load_pem_private_key(ca_key_path.read_bytes(), password=None)
        ca_cert = x509.load_pem_x509_certificate(ca_crt_path.read_bytes())
        print("[certs] Reusing existing Root CA (pass --force-ca to rotate)")
        return ca_key, ca_cert

    ca_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    now = datetime.datetime.now(datetime.timezone.utc)
    subject = issuer = x509.Name([
        x509.NameAttribute(NameOID.COUNTRY_NAME, "VN"),
        x509.NameAttribute(NameOID.ORGANIZATION_NAME, "YT-Local-DNS Lab"),
        x509.NameAttribute(NameOID.COMMON_NAME, "YT-Local-DNS Root CA"),
    ])

    ca_cert = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(issuer)
        .public_key(ca_key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(days=1))
        .not_valid_after(now + datetime.timedelta(days=3650))
        .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
        .add_extension(
            x509.KeyUsage(
                digital_signature=True,
                content_commitment=False,
                key_encipherment=False,
                data_encipherment=False,
                key_agreement=False,
                key_cert_sign=True,
                crl_sign=True,
                encipher_only=False,
                decipher_only=False,
            ),
            critical=True,
        )
        .add_extension(x509.SubjectKeyIdentifier.from_public_key(ca_key.public_key()), critical=False)
        .sign(ca_key, hashes.SHA256())
    )

    ca_key_path.write_bytes(
        ca_key.private_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PrivateFormat.TraditionalOpenSSL,
            encryption_algorithm=serialization.NoEncryption(),
        )
    )
    ca_crt_path.write_bytes(ca_cert.public_bytes(serialization.Encoding.PEM))
    (CERTS_DIR / "ca.der").write_bytes(ca_cert.public_bytes(serialization.Encoding.DER))
    print("[certs] Generated new Root CA -> certs/ca.crt")
    return ca_key, ca_cert


def get_advertise_ip(cfg: dict) -> str:
    pub = str(cfg.get("publicIp") or "").strip()
    bind = str(cfg.get("bindIp") or "").strip()
    target = pub or bind
    if not target or target == "0.0.0.0":
        raise SystemExit("[FATAL] Set publicIp in config.json when bindIp is 0.0.0.0")
    return target


def generate_server_cert(
    ca_key: rsa.RSAPrivateKey,
    ca_cert: x509.Certificate,
    cfg: dict,
) -> None:
    srv_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    now = datetime.datetime.now(datetime.timezone.utc)
    adv_ip = get_advertise_ip(cfg)

    dns_names = set(cfg["hijackDomains"])
    for suf in cfg.get("hijackSuffixes", []):
        dns_names.add(f"*.{suf}")
    dns_names.update({
        cfg["dnsHostname"],
        "youtube.com",
        "*.youtube.com",
        "*.googlevideo.com",
        "youtubei.googleapis.com",
    })

    san_entries: list[x509.GeneralName] = [x509.DNSName(d) for d in sorted(dns_names)]
    san_ips = {adv_ip, "127.0.0.1"}
    if cfg.get("bindIp") and cfg["bindIp"] != "0.0.0.0":
        san_ips.add(cfg["bindIp"])
    for ip_str in sorted(san_ips):
        try:
            san_entries.append(x509.IPAddress(ipaddress.ip_address(ip_str)))
        except ValueError:
            pass

    subject = x509.Name([
        x509.NameAttribute(NameOID.ORGANIZATION_NAME, "YT-Local-DNS Lab"),
        x509.NameAttribute(NameOID.COMMON_NAME, cfg["dnsHostname"]),
    ])

    ca_ski = ca_cert.extensions.get_extension_for_class(x509.SubjectKeyIdentifier).value

    srv_cert = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(ca_cert.subject)
        .public_key(srv_key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(days=1))
        .not_valid_after(now + datetime.timedelta(days=365))
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .add_extension(
            x509.KeyUsage(
                digital_signature=True,
                content_commitment=False,
                key_encipherment=True,
                data_encipherment=False,
                key_agreement=False,
                key_cert_sign=False,
                crl_sign=False,
                encipher_only=False,
                decipher_only=False,
            ),
            critical=True,
        )
        .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), critical=False)
        .add_extension(x509.SubjectAlternativeName(san_entries), critical=False)
        .add_extension(x509.SubjectKeyIdentifier.from_public_key(srv_key.public_key()), critical=False)
        .add_extension(x509.AuthorityKeyIdentifier.from_issuer_subject_key_identifier(ca_ski), critical=False)
        .sign(ca_key, hashes.SHA256())
    )

    (CERTS_DIR / "server.key").write_bytes(
        srv_key.private_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PrivateFormat.TraditionalOpenSSL,
            encryption_algorithm=serialization.NoEncryption(),
        )
    )
    (CERTS_DIR / "server.crt").write_bytes(srv_cert.public_bytes(serialization.Encoding.PEM))
    print(f"[certs] Generated Server TLS cert (SANs: {', '.join(sorted(dns_names))}, IPs: {', '.join(sorted(san_ips))})")


def build_mobileconfig(ca_der: bytes, cfg: dict, mode: str, wifi_only: bool = False) -> str:
    ca_b64 = base64.b64encode(ca_der).decode("ascii")
    ca_b64_wrapped = "\n".join(ca_b64[i:i + 64] for i in range(0, len(ca_b64), 64))

    root_uuid = str(uuid.uuid4()).upper()
    ca_uuid = str(uuid.uuid4()).upper()
    dns_uuid = str(uuid.uuid4()).upper()

    target_ip = get_advertise_ip(cfg)
    dns_host = cfg["dnsHostname"]
    scope_suffix = "wifi" if wifi_only else "all"
    net_label = "Wi-Fi Only" if wifi_only else "Wi-Fi + 4G/5G"

    match_domains = list(cfg["hijackDomains"])
    for suf in cfg.get("hijackSuffixes", []):
        clean_suf = suf.lstrip(".")
        if clean_suf not in match_domains:
            match_domains.append(clean_suf)
    match_domains_xml = "\n".join(f"                    <string>{d}</string>" for d in match_domains)

    ca_payload = f"""        <dict>
            <key>PayloadCertificateFileName</key>
            <string>yt-local-dns-ca.cer</string>
            <key>PayloadContent</key>
            <data>
{ca_b64_wrapped}
            </data>
            <key>PayloadDescription</key>
            <string>Local Root CA for YT-Local-DNS MITM proxy</string>
            <key>PayloadDisplayName</key>
            <string>YT-Local-DNS Root CA</string>
            <key>PayloadIdentifier</key>
            <string>local.ytdns.ca.{mode}.{scope_suffix}</string>
            <key>PayloadType</key>
            <string>com.apple.security.root</string>
            <key>PayloadUUID</key>
            <string>{ca_uuid}</string>
            <key>PayloadVersion</key>
            <integer>1</integer>
        </dict>"""

    dns_payload = ""
    if mode == "doh":
        dns_settings = f"""                <key>DNSProtocol</key>
                <string>HTTPS</string>
                <key>ServerAddresses</key>
                <array>
                    <string>{target_ip}</string>
                </array>
                <key>ServerURL</key>
                <string>https://{dns_host}/dns-query</string>
                <key>SupplementalMatchDomains</key>
                <array>
{match_domains_xml}
                </array>"""
        display_name = f"YT-Local-DNS (Split DoH · {net_label})"
        desc = f"Split-DNS over HTTPS ({target_ip}:443, {net_label}) for YouTube only + Root CA. Other websites bypass directly."
    elif mode == "dot":
        dns_settings = f"""                <key>DNSProtocol</key>
                <string>TLS</string>
                <key>ServerAddresses</key>
                <array>
                    <string>{target_ip}</string>
                </array>
                <key>ServerName</key>
                <string>{dns_host}</string>
                <key>SupplementalMatchDomains</key>
                <array>
{match_domains_xml}
                </array>"""
        display_name = f"YT-Local-DNS (Split DoT · {net_label})"
        desc = f"Split-DNS over TLS ({target_ip}:853, {net_label}) for YouTube only + Root CA. Other websites bypass directly."
    else:
        dns_settings = ""
        display_name = "YT-Local-DNS (CA Only)"
        desc = f"Root CA only. Set Wi-Fi DNS manually to {target_ip}."

    if dns_settings:
        if wifi_only:
            on_demand_xml = """                <dict>
                    <key>Action</key>
                    <string>Connect</string>
                    <key>InterfaceTypeMatch</key>
                    <string>WiFi</string>
                </dict>
                <dict>
                    <key>Action</key>
                    <string>Disconnect</string>
                </dict>"""
        else:
            on_demand_xml = """                <dict>
                    <key>Action</key>
                    <string>Connect</string>
                </dict>"""

        dns_payload = f"""
        <dict>
            <key>DNSSettings</key>
            <dict>
{dns_settings}
            </dict>
            <key>OnDemandRules</key>
            <array>
{on_demand_xml}
            </array>
            <key>PayloadDescription</key>
            <string>Smart DNS pointing YouTube API to {target_ip} ({net_label})</string>
            <key>PayloadDisplayName</key>
            <string>YT-Local-DNS ({mode.upper()} · {net_label})</string>
            <key>PayloadIdentifier</key>
            <string>local.ytdns.dns.{mode}.{scope_suffix}</string>
            <key>PayloadType</key>
            <string>com.apple.dnsSettings.managed</string>
            <key>PayloadUUID</key>
            <string>{dns_uuid}</string>
            <key>PayloadVersion</key>
            <integer>1</integer>
        </dict>"""

    return f"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>PayloadContent</key>
    <array>
{ca_payload}
{dns_payload}
    </array>
    <key>PayloadDescription</key>
    <string>{desc}</string>
    <key>PayloadDisplayName</key>
    <string>{display_name}</string>
    <key>PayloadIdentifier</key>
    <string>local.ytdns.profile.{mode}.{scope_suffix}</string>
    <key>PayloadOrganization</key>
    <string>YT-Local-DNS Lab</string>
    <key>PayloadRemovalDisallowed</key>
    <false/>
    <key>PayloadType</key>
    <string>Configuration</string>
    <key>PayloadUUID</key>
    <string>{root_uuid}</string>
    <key>PayloadVersion</key>
    <integer>1</integer>
</dict>
</plist>
"""


def main() -> None:
    CERTS_DIR.mkdir(parents=True, exist_ok=True)
    PROFILES_DIR.mkdir(parents=True, exist_ok=True)

    cfg = load_config()
    ca_key, ca_cert = generate_ca()
    generate_server_cert(ca_key, ca_cert, cfg)

    ca_der = ca_cert.public_bytes(serialization.Encoding.DER)
    allow_cellular = cfg.get("allowCellular", True)
    outputs = [
        ("yt-local-dns-doh.mobileconfig", "doh", not allow_cellular),
        ("yt-local-dns-dot.mobileconfig", "dot", not allow_cellular),
        ("yt-local-dns-doh-wifi-only.mobileconfig", "doh", True),
        ("yt-local-dns-ca-only.mobileconfig", "ca-only", False),
    ]
    for filename, mode, wifi_only in outputs:
        out_path = PROFILES_DIR / filename
        out_path.write_text(build_mobileconfig(ca_der, cfg, mode, wifi_only=wifi_only), encoding="utf-8")
        print(f"[profiles] Wrote {out_path.name}")


if __name__ == "__main__":
    main()
