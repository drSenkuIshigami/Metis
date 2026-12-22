"""Host Metis WebDAV on one Windows network interface."""

import argparse
import getpass
import hashlib
import ipaddress
from datetime import datetime, timedelta, timezone
from pathlib import Path

from cheroot.ssl.builtin import BuiltinSSLAdapter
from cheroot.wsgi import Server
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID
from wsgidav.fs_dav_provider import FileResource, FilesystemProvider
from wsgidav.wsgidav_app import WsgiDAVApp


class DigestFileResource(FileResource):
    def get_etag(self):
        with self.get_content() as stream:
            return hashlib.file_digest(stream, "sha256").hexdigest()


class DigestFilesystemProvider(FilesystemProvider):
    def get_resource_inst(self, path, environ):
        resource = super().get_resource_inst(path, environ)
        if isinstance(resource, FileResource):
            return DigestFileResource(path, environ, resource._file_path)
        return resource


def certificate_files(state, address):
    ca_file = state / "metis-ca.cer"
    ca_key_file = state / "ca-key.pem"
    now = datetime.now(timezone.utc)

    def key():
        return rsa.generate_private_key(public_exponent=65537, key_size=2048)

    def name(common_name):
        return x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, common_name)])

    def builder(subject, public_key, issuer, days):
        return (x509.CertificateBuilder().subject_name(subject).issuer_name(issuer)
                .public_key(public_key).serial_number(x509.random_serial_number())
                .not_valid_before(now - timedelta(minutes=5))
                .not_valid_after(now + timedelta(days=days)))

    def save_key(path, private_key):
        path.write_bytes(private_key.private_bytes(
            serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption()))

    if ca_file.exists() or ca_key_file.exists():
        ca = x509.load_der_x509_certificate(ca_file.read_bytes())
        ca_key = serialization.load_pem_private_key(ca_key_file.read_bytes(), None)
    else:
        ca_key = key()
        ca_name = name("Metis Local Sync CA")
        ca = (builder(ca_name, ca_key.public_key(), ca_name, 1825)
              .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
              .add_extension(x509.SubjectKeyIdentifier.from_public_key(ca_key.public_key()),
                             critical=False)
              .add_extension(x509.KeyUsage(False, False, False, False, False,
                                           True, True, False, False), critical=True)
              .sign(ca_key, hashes.SHA256()))
        save_key(ca_key_file, ca_key)
        ca_file.write_bytes(ca.public_bytes(serialization.Encoding.DER))

    server_key = key()
    leaf = (builder(name(str(address)), server_key.public_key(), ca.subject, 30)
            .add_extension(x509.AuthorityKeyIdentifier.from_issuer_public_key(
                ca_key.public_key()), critical=False)
            .add_extension(x509.SubjectAlternativeName([x509.IPAddress(address)]),
                           critical=False)
            .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]),
                           critical=False)
            .sign(ca_key, hashes.SHA256()))
    cert_file, key_file = state / "server.pem", state / "server-key.pem"
    cert_file.write_bytes(leaf.public_bytes(serialization.Encoding.PEM))
    save_key(key_file, server_key)
    return ca_file, cert_file, key_file


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--address", type=ipaddress.IPv4Address, required=True)
    parser.add_argument("--port", type=int, default=2345)
    args = parser.parse_args()
    if args.address.is_unspecified or args.address.is_multicast:
        parser.error("Choose the PC's Wi-Fi IPv4 address.")
    password = getpass.getpass("WebDAV password (same on both devices): ")
    if not password or not password.isascii():
        parser.error("Enter a nonempty ASCII password.")

    state = Path(__file__).resolve().parents[1] / "Phase-0" / "lan-sync"
    server, ca = create_server(state, args.address, args.port, password)
    print(f"WebDAV URL: https://{args.address}:{args.port}/", flush=True)
    print(f"Username: metis | CA certificate: {ca}", flush=True)
    try:
        server.start()
    except KeyboardInterrupt:
        pass
    finally:
        server.stop()


def create_server(state, address, port, password, wrap_app=None, numthreads=1):
    data = state / "data"
    data.mkdir(parents=True, exist_ok=True)
    ca, cert, key = certificate_files(state, address)
    app = WsgiDAVApp({
        "provider_mapping": {"/": DigestFilesystemProvider(str(data))},
        "simple_dc": {"user_mapping": {"*": {"metis": {"password": password}}}},
        "http_authenticator": {
            "accept_basic": True, "accept_digest": False, "default_to_digest": False,
        },
        "cors": {
            "allow_origin": ["null"],
            "allow_headers": ["Authorization", "Content-Type", "Depth", "If-Match",
                              "If-None-Match", "Cache-Control", "Pragma"],
            "allow_methods": ["OPTIONS", "GET", "HEAD", "PROPFIND", "MKCOL", "PUT",
                              "DELETE"],
            "expose_headers": ["ETag", "Last-Modified", "DAV"],
        },
        "dir_browser": {"enable": False},
        "verbose": 1,
    })
    # Keep conditional writes and reads serialized on the local filesystem.
    server = Server((str(address), port), wrap_app(app) if wrap_app else app, numthreads=numthreads)
    server.ssl_adapter = BuiltinSSLAdapter(str(cert), str(key))
    return server, ca


if __name__ == "__main__":
    main()
