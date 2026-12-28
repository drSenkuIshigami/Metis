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
from qrcode.constants import ERROR_CORRECT_Q
from cryptography import x509
from cryptography.hazmat.primitives import hashes

from host import create_server
from phone_relay import PhoneRelay


class PairingEndpoint:
    def __init__(self, relay):
        self.token = secrets.token_urlsafe(16)
        self.pairing = None
        self.relay = relay
        self.local_lock = threading.Lock()

    def wrap(self, dav):
        def application(environ, start_response):
            relay_result = self.relay.dispatch(environ, start_response)
            if relay_result is not None:
                return relay_result
            if environ.get("PATH_INFO") != "/metis-pair":
                def local_response():
                    with self.local_lock:
                        result = dav(environ, start_response)
                        try:
                            yield from result
                        finally:
                            if hasattr(result, "close"):
                                result.close()
                return local_response()
            supplied = environ.get("HTTP_AUTHORIZATION", "")
            if (environ.get("REQUEST_METHOD") != "GET" or
                    not secrets.compare_digest(supplied.encode("utf-8"),
                                               ("Bearer " + self.token).encode())):
                start_response("403 Forbidden", [("Content-Length", "0")])
                return [b""]
            # Read the public offer and its credential together. A replacement offer
            # must never be returned with the previous target's registration token.
            with self.relay.lock:
                info = self.relay.info()
                _, offer_token = self.relay.get_pair_offer()
                expired = self.relay.has_expired_offer() or ("scopeOffer" in info and not offer_token)
                phone_token = self.relay.issue_phone_offer() if info.get("revoked") and not expired else None
            if expired:
                payload = {"id": self.pairing["id"], "url": self.pairing["url"],
                           "requiresScopeOffer": True, "offerExpired": True}
            elif "scopeOffer" in info:
                pair_info = {
                    key: info[key]
                    for key in ("hubSupported", "scopeTransportSupported", "targetsCount", "scopeOffer")
                    if key in info
                }
                # The Android wire format expects both fields. The target encryption key
                # is negotiated at registration, so never disclose the host workspace key.
                payload = {**self.pairing, **pair_info, "password": offer_token,
                           "encryptKey": secrets.token_urlsafe(32)}
            elif phone_token:
                # Never expose the master password or the revoked target's keys.
                payload = {**self.pairing, "password": phone_token, "encryptKey": secrets.token_urlsafe(32),
                           "hubSupported": True, "scopeTransportSupported": True, "phoneSelectionOnly": True}
            elif "scope" in info:
                # The QR identifies this host, not the phone that already paired.
                payload = {"id": self.pairing["id"], "url": self.pairing["url"],
                           "requiresScopeOffer": True}
            else:
                payload = {**self.pairing, **info}
            body = json.dumps(payload, separators=(",", ":")).encode()
            start_response("200 OK", [("Content-Type", "application/json"),
                                      ("Cache-Control", "no-store"),
                                      ("Content-Length", str(len(body)))])
            return [body]
        return application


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
    parser.add_argument("--profile", default="Default")
    parser.add_argument("--device-id", default="")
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

    relay = PhoneRelay(args.state, credentials["password"], args.profile)
    endpoint = PairingEndpoint(relay)
    server, ca = create_server(args.state, args.address, 2347, credentials["password"],
                               endpoint.wrap, numthreads=12)
    public_ca = ca.read_bytes()
    device_id = hashlib.sha256(public_ca).hexdigest()
    url = f"https://{args.address}:2347/"
    pairing = {"v": 1, "id": device_id, "url": url, "userName": "metis", "profile": args.profile,
               "ca": base64.b64encode(public_ca).decode(), **credentials}
    if args.device_id:
        pairing["deviceId"] = args.device_id
    endpoint.pairing = pairing
    leaf = x509.load_pem_x509_certificate((args.state / "server.pem").read_bytes())
    fingerprint = leaf.fingerprint(hashes.SHA256())
    encoded_pin = base64.urlsafe_b64encode(fingerprint).decode().rstrip("=")
    code = f"M2:{args.address}:{endpoint.token}.{encoded_pin}"
    image = qrcode.make(code, image_factory=SvgPathImage,
                        error_correction=ERROR_CORRECT_Q, border=4)
    buffer = io.BytesIO()
    image.save(buffer)
    server.prepare()
    threading.Thread(target=discovery, args=(device_id, url),
                     daemon=True).start()
    # Keep the administrative password separate from the target credentials.
    print("METIS_WIFI_READY " + json.dumps(dict(
        pairing, hubSupported=True, scopeTransportSupported=True, leafFingerprint=fingerprint.hex(),
        qr="data:image/svg+xml;base64," +
        base64.b64encode(buffer.getvalue()).decode())), flush=True)
    try:
        server.serve()
    finally:
        server.stop()


if __name__ == "__main__":
    main()
