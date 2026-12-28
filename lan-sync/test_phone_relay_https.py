"""Exercise real TLS, WSGI routing and two independently started Windows hosts."""

import base64
import hashlib
import http.client
import ipaddress
import io
import json
import ssl
import tempfile
import threading
import unittest
from pathlib import Path

from desktop_host import PairingEndpoint
from host import create_server
from phone_relay import PhoneRelay


class PhoneRelayHttpsTest(unittest.TestCase):
    def test_scoped_mailbox_round_trip_over_pinned_https(self):
        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory)
            password = "owner-password"
            relay = PhoneRelay(state, password, "Work")
            endpoint = PairingEndpoint(relay)
            server, certificate = create_server(state, ipaddress.IPv4Address("127.0.0.1"), 0, password, endpoint.wrap, numthreads=12)
            server.prepare()
            port = server.socket.getsockname()[1]
            thread = threading.Thread(target=server.serve, daemon=True)
            thread.start()
            tls = ssl.create_default_context(cadata=ssl.DER_cert_to_PEM_cert(certificate.read_bytes()))

            def request(method, path, auth, body=None):
                conn = http.client.HTTPSConnection("127.0.0.1", port, context=tls, timeout=10)
                try:
                    conn.request(method, path, body=json.dumps(body) if body is not None else None, headers={"Authorization": auth})
                    response = conn.getresponse()
                    return response.status, response.read()
                finally:
                    conn.close()

            try:
                target = "a" * 32
                registration = {"profile": "Work", "workspaceId": target, "encryptKey": "k" * 43,
                                "relaySecret": "s" * 43, "scope": {"targetId": target, "revision": 1,
                                    "name": "Work", "projectIds": ["work"], "pluginIds": []}}
                owner = "Basic " + base64.b64encode(("metis:" + password).encode()).decode()
                status, data = request("POST", "/metis-relay/register", owner, registration)
                self.assertEqual(status, 200)
                info = json.loads(data)
                pc = "Basic " + base64.b64encode(("metis:" + info["password"]).encode()).decode()
                phone = "Bearer " + info["relaySecret"]
                ciphertext = base64.b64encode(b"opaque-encrypted-delivery" * 3).decode()
                message = {"targetId": target, "revision": 1, "sequence": 1,
                           "messageId": hashlib.sha256(ciphertext.encode()).hexdigest(), "ciphertext": ciphertext}
                path = f"/metis-scoped/{target}/1/phone-to-pc"
                self.assertEqual(request("PUT", path + "/message", phone, message)[0], 200)
                self.assertEqual(request("GET", path + "/message", owner)[0], 403)
                self.assertEqual(json.loads(request("GET", path + "/message", pc)[1])["value"], message)
                ack = {key: value for key, value in message.items() if key != "ciphertext"}
                self.assertEqual(request("POST", path + "/ack", pc, ack)[0], 200)
                self.assertEqual(json.loads(request("GET", path + "/ack", phone)[1])["value"], ack)
                self.assertEqual(request("GET", "/super-productivity/sync-data.json", pc)[0], 403)
            finally:
                server.stop()
                thread.join(5)

    def test_scoped_qr_requires_a_fresh_offer_without_leaking_existing_target(self):
        with tempfile.TemporaryDirectory() as directory:
            relay = PhoneRelay(Path(directory), "legacy-password", "Work")
            endpoint = PairingEndpoint(relay)
            endpoint.pairing = {"id": "d" * 64, "url": "https://127.0.0.1:2347/",
                                "password": "legacy-password", "encryptKey": "legacy-key"}
            app = endpoint.wrap(lambda *_: self.fail("Scoped request fell through to legacy DAV"))

            def request(path, method, auth, payload=b""):
                result = []
                environ = {"PATH_INFO": path, "REQUEST_METHOD": method, "HTTP_AUTHORIZATION": auth,
                           "CONTENT_LENGTH": str(len(payload)), "wsgi.input": io.BytesIO(payload)}
                body = b"".join(app(environ, lambda status, _: result.append(status)))
                return result[0], body

            target_id = "a" * 32
            registration = {"profile": "Work", "workspaceId": target_id,
                            "encryptKey": "k" * 43, "relaySecret": "s" * 43,
                            "scope": {"targetId": target_id, "revision": 1, "name": "Work PC",
                                      "projectIds": ["work"], "pluginIds": []}}
            owner = "Basic " + base64.b64encode(b"metis:legacy-password").decode()
            self.assertEqual(request("/metis-relay/register", "POST", owner, json.dumps(registration).encode())[0], "200 OK")
            status, body = request("/metis-pair", "GET", "Bearer " + endpoint.token)
            self.assertEqual(status, "200 OK")
            info = json.loads(body)
            self.assertEqual(set(info), {"id", "url", "requiresScopeOffer"})
            self.assertTrue(info["requiresScopeOffer"])
            self.assertNotIn(target_id.encode(), body)
            target = "Basic " + base64.b64encode(("metis:" + relay.info()["password"]).encode()).decode()
            self.assertEqual(request("/super-productivity/sync-data.json", "GET", target)[0], "403 Forbidden")
            offer = {"scope": {**registration["scope"], "targetId": "b" * 32},
                     "projects": [{"id": "work", "title": "Work"}]}
            self.assertEqual(request("/metis-scoped-setup", "POST", owner, json.dumps(offer).encode())[0], "200 OK")
            status, body = request("/metis-pair", "GET", "Bearer " + endpoint.token)
            self.assertEqual(status, "200 OK")
            offered = json.loads(body)
            self.assertEqual(offered["scopeOffer"], offer)
            for key in ("workspaceId", "scope", "relaySecret", "phoneDeviceId"):
                self.assertNotIn(key, offered)
            self.assertNotIn(target_id.encode(), body)
            self.assertNotEqual(offered["password"], relay.info()["password"])
            self.assertNotEqual(offered["password"], "legacy-password")
            self.assertNotEqual(offered["encryptKey"], relay.info()["encryptKey"])
            self.assertNotEqual(offered["encryptKey"], endpoint.pairing["encryptKey"])
            self.assertEqual(offered["password"], relay.get_pair_offer()[1])
            stored = json.loads(relay.offer_path.read_text(encoding="utf-8"))
            stored["offerExpiresAt"] = 0
            relay.offer_path.write_text(json.dumps(stored), encoding="utf-8")
            status, body = request("/metis-pair", "GET", "Bearer " + endpoint.token)
            self.assertEqual(status, "200 OK")
            self.assertEqual(json.loads(body), {"id": endpoint.pairing["id"], "url": endpoint.pairing["url"],
                                               "requiresScopeOffer": True, "offerExpired": True})

    def test_revoked_target_can_pair_again_from_phone_without_disclosing_credentials(self):
        with tempfile.TemporaryDirectory() as directory:
            relay = PhoneRelay(Path(directory), "owner", "Work")
            endpoint = PairingEndpoint(relay)
            endpoint.pairing = {"id": "d" * 64, "url": "https://127.0.0.1:2347/",
                                "password": "owner", "encryptKey": "workspace-key"}
            app = endpoint.wrap(lambda *_: self.fail("Unexpected DAV access"))

            def basic(password):
                return "Basic " + base64.b64encode(("metis:" + password).encode()).decode()

            def request(path, payload=None, auth=basic("owner")):
                body = json.dumps(payload).encode() if payload is not None else b""
                env = {"PATH_INFO": path, "REQUEST_METHOD": "POST" if body else "GET",
                       "HTTP_AUTHORIZATION": auth, "CONTENT_LENGTH": str(len(body)),
                       "wsgi.input": io.BytesIO(body)}
                result = []
                data = b"".join(app(env, lambda status, _: result.append(status)))
                return result[0], data

            def register(tid, auth, source="phone"):
                return request("/metis-relay/register", {
                    "profile": "Work", "workspaceId": tid, "encryptKey": "k" * 43, "relaySecret": "s" * 43,
                    "bootstrapSource": source, "scope": {"targetId": tid, "name": "Work",
                        "revision": 1, "projectIds": ["one", "two"], "pluginIds": []}
                }, auth)

            old, new = "a" * 32, "b" * 32
            initial = json.loads(register(old, basic("owner"))[1])
            request("/metis-relay/targets/revoke", {"targetId": old})
            status, body = request("/metis-pair", auth="Bearer " + endpoint.token)
            self.assertEqual(status, "200 OK")
            qr = json.loads(body)
            self.assertTrue(qr["phoneSelectionOnly"])
            for value in [old, "owner", "workspace-key", initial["password"], initial["encryptKey"], initial["relaySecret"]]:
                self.assertNotIn(value.encode(), body)
            auth = basic(qr["password"])
            self.assertEqual(register(old, auth)[0], "409 Conflict")
            self.assertEqual(register(new, auth, "pc")[0], "409 Conflict")
            self.assertEqual(request("/metis-relay/targets", {}, auth)[0], "403 Forbidden")
            self.assertEqual(request("/metis-relay/register", {"workspaceId": new}, auth)[0], "403 Forbidden")
            self.assertEqual(register(new, auth)[0], "200 OK")
            self.assertEqual(register(new, auth)[0], "200 OK")
            self.assertEqual(register("c" * 32, auth)[0], "403 Forbidden")
            self.assertEqual(relay.info()["workspaceId"], new)
            self.assertTrue(relay.targets[old]["revoked"])
            self.assertEqual(json.loads(request("/metis-pair", auth="Bearer " + endpoint.token)[1]),
                             {"id": endpoint.pairing["id"], "url": endpoint.pairing["url"], "requiresScopeOffer": True})
            request("/metis-relay/targets/revoke", {"targetId": new})
            token = relay.issue_phone_offer()
            relay.phone_offer = (token, 0)
            self.assertEqual(register("c" * 32, basic(token))[0], "403 Forbidden")

    def test_shared_workspace_and_legacy_store(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            workspace = "a" * 32
            secret = "s" * 43
            password = "test-password"
            basic = "Basic " + base64.b64encode(f"metis:{password}".encode()).decode()
            authorization = "Bearer " + secret
            store = {}
            lock = threading.Lock()
            stop = threading.Event()
            servers = []
            threads = []

            def launch(name):
                state = root / name
                state.mkdir()
                relay = PhoneRelay(state, password, "Work")
                endpoint = PairingEndpoint(relay)
                server, certificate = create_server(state, ipaddress.IPv4Address("127.0.0.1"), 0, password, endpoint.wrap, numthreads=12)
                server.prepare()
                port = server.socket.getsockname()[1]
                thread = threading.Thread(target=server.serve, daemon=True)
                thread.start()
                servers.append(server)
                threads.append(thread)
                tls = ssl.create_default_context(cadata=ssl.DER_cert_to_PEM_cert(certificate.read_bytes()))

                def request(method, path, payload=None, auth=basic, **extra):
                    connection = http.client.HTTPSConnection("127.0.0.1", port, context=tls, timeout=10)
                    try:
                        connection.request(method, path, body=payload, headers={"Authorization": auth, **extra})
                        response = connection.getresponse()
                        return response.status, dict(response.getheaders()), response.read()
                    finally:
                        connection.close()

                registration = {"profile": "Work", "workspaceId": workspace,
                                "encryptKey": "k" * 43, "relaySecret": secret}
                self.assertEqual(request("POST", "/metis-relay/register", json.dumps(registration))[0], 200)

                def phone():
                    while not stop.is_set():
                        try:
                            status, _, data = request("POST", "/metis-relay/poll", "{}", auth=authorization)
                            if status != 200:
                                return
                            incoming = json.loads(data)
                            if "id" not in incoming:
                                continue
                            path = incoming["path"]
                            with lock:
                                if incoming["method"] == "PUT":
                                    old = store.get(path)
                                    expected = incoming["headers"]["if-match"]
                                    if expected and (not old or old[0] != expected):
                                        result = {"status": 412}
                                    else:
                                        raw = base64.b64decode(incoming["body"])
                                        tag = '"' + hashlib.sha256(raw).hexdigest() + '"'
                                        store[path] = (tag, raw)
                                        result = {"status": 201}
                                elif path in store:
                                    tag, raw = store[path]
                                    result = {"status": 200, "headers": {"ETag": tag}, "body": base64.b64encode(raw).decode()}
                                else:
                                    result = {"status": 404}
                            request("POST", "/metis-relay/complete", json.dumps({"id": incoming["id"], **result}), auth=authorization)
                        except (OSError, http.client.HTTPException):
                            return

                worker = threading.Thread(target=phone, daemon=True)
                worker.start()
                threads.append(worker)
                # Wait until the authenticated phone poll has reached the host.
                for _ in range(100):
                    if relay.last_poll:
                        break
                    stop.wait(0.02)
                self.assertTrue(relay.last_poll)
                return request

            try:
                home = launch("home")
                office = launch("office")
                path = f"/metis-hub/{workspace}/super-productivity/sync-data.json"
                self.assertEqual(home("PUT", path, b"home")[0], 201)
                status, headers, body = office("GET", path)
                self.assertEqual((status, body), (200, b"home"))
                revision = headers["ETag"]
                self.assertEqual(office("PUT", path, b"office", **{"If-Match": revision})[0], 201)
                self.assertEqual(home("PUT", path, b"stale", **{"If-Match": revision})[0], 412)
                self.assertEqual(home("GET", path)[2], b"office")
                self.assertEqual(home("GET", path, auth="Basic wrong")[0], 401)
                self.assertEqual(home("MKCOL", "/super-productivity")[0], 201)
                self.assertEqual(home("PUT", "/super-productivity/sync-data.json", b"legacy")[0], 201)
                self.assertEqual(home("GET", "/super-productivity/sync-data.json")[2], b"legacy")
                self.assertEqual(office("GET", path)[2], b"office")
            finally:
                stop.set()
                for server in servers:
                    server.stop()
                for thread in threads:
                    thread.join(5)


if __name__ == "__main__":
    unittest.main()
