"""Packaged, private LAN sync service started by Metis Desktop."""

import argparse
import base64
import hashlib
import ipaddress
import io
import json
import secrets
import socket
import threading
from pathlib import Path

import qrcode
from qrcode.image.svg import SvgPathImage
from cryptography import x509
from cryptography.hazmat.primitives import hashes

from host import create_server


def discovery(device_id, url):
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as receiver:
        receiver.bind(("", 2346))
        expected = ("metis-discover:" + device_id).encode()
        response = json.dumps({"id": device_id, "url": url}).encode()
        while True:
            message, sender = receiver.recvfrom(256)
            if message == expected:
                receiver.sendto(response, sender)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--state", type=Path, required=True)
    parser.add_argument("--address", type=ipaddress.IPv4Address, required=True)
    args = parser.parse_args()
    args.state.mkdir(parents=True, exist_ok=True)
    credentials_file = args.state / "credentials.json"
    if credentials_file.exists():
        credentials = json.loads(credentials_file.read_text(encoding="utf-8"))
    else:
        credentials = {"password": secrets.token_urlsafe(32),
                       "encryptKey": secrets.token_urlsafe(32)}
        with credentials_file.open("x", encoding="utf-8") as handle:
            json.dump(credentials, handle)

    server, ca = create_server(args.state, args.address, 2347, credentials["password"])
    public_ca = ca.read_bytes()
    device_id = hashlib.sha256(public_ca).hexdigest()
    url = f"https://{args.address}:2347/"
    pairing = {"v": 1, "id": device_id, "url": url, "userName": "metis",
               "ca": base64.b64encode(public_ca).decode(), **credentials}
    image = qrcode.make(json.dumps(pairing, separators=(",", ":")),
                        image_factory=SvgPathImage, border=4)
    buffer = io.BytesIO()
    image.save(buffer)
    server.prepare()
    threading.Thread(target=discovery, args=(device_id, url),
                     daemon=True).start()
    leaf = x509.load_pem_x509_certificate((args.state / "server.pem").read_bytes())
    print("METIS_WIFI_READY " + json.dumps(dict(
        pairing, leafFingerprint=leaf.fingerprint(hashes.SHA256()).hex(),
        qr="data:image/svg+xml;base64," +
        base64.b64encode(buffer.getvalue()).decode())), flush=True)
    try:
        server.serve()
    finally:
        server.stop()


if __name__ == "__main__":
    main()
