import base64
import hashlib
import io
import json
import tempfile
import threading
import unittest
from pathlib import Path

from phone_relay import PhoneRelay


class PhoneRelayTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.password = "password"
        self.basic = "Basic " + base64.b64encode(b"metis:password").decode()
        self.workspace = "a" * 32
        self.secret = "s" * 43
        self.registration = {"profile": "Work", "workspaceId": self.workspace,
                             "encryptKey": "k" * 43, "relaySecret": self.secret}

    def call(self, relay, path, method="POST", body=b"", auth=None, **headers):
        result = []
        environ = {"PATH_INFO": path, "REQUEST_METHOD": method,
                   "HTTP_AUTHORIZATION": auth or self.basic, "CONTENT_LENGTH": str(len(body)),
                   "wsgi.input": io.BytesIO(body), **headers}
        response = relay.dispatch(environ, lambda status, values: result.append((status, dict(values))))
        return (*result[0], b"".join(response)) if response is not None else None

    def register(self, name):
        folder = self.root / name
        folder.mkdir()
        relay = PhoneRelay(folder, self.password, "Work")
        self.assertEqual(self.call(relay, "/metis-relay/register", body=json.dumps(self.registration).encode())[0], "200 OK")
        return relay

    def test_profile_and_workspace_isolation(self):
        relay = self.register("home")
        altered = {**self.registration, "profile": "Personal"}
        self.assertEqual(self.call(relay, "/metis-relay/register", body=json.dumps(altered).encode())[0], "400 Bad Request")
        altered = {**self.registration, "workspaceId": "b" * 32}
        self.assertEqual(self.call(relay, "/metis-relay/register", body=json.dumps(altered).encode())[0], "409 Conflict")
        self.assertEqual(self.call(relay, "/metis-hub/" + "b" * 32 + "/sync-data.json", "GET")[0], "404 Not Found")
        self.assertEqual(self.call(relay, "/metis-relay/poll", auth="Bearer wrong")[0], "403 Forbidden")
        self.assertIsNone(self.call(relay, "/super-productivity/sync-data.json", "GET"))

    def test_restricted_target_fails_closed_until_projection_is_ready(self):
        folder = self.root / "restricted"
        folder.mkdir()
        relay = PhoneRelay(folder, self.password, "Work")
        scope = {"targetId": self.workspace, "revision": 1, "name": "Office",
                 "projectIds": ["project-work"], "pluginIds": ["personal-ledger"]}
        registration = {**self.registration, "scope": scope}
        status, _, body = self.call(relay, "/metis-relay/register", body=json.dumps(registration).encode())
        self.assertEqual(status, "200 OK")
        info = json.loads(body)
        self.assertFalse(info["scopeReady"])
        self.assertNotEqual(info["password"], self.password)
        self.assertNotEqual(info["encryptKey"], registration["encryptKey"])
        self.assertNotEqual(info["relaySecret"], registration["relaySecret"])
        target_auth = "Basic " + base64.b64encode(("metis:" + info["password"]).encode()).decode()
        self.assertEqual(self.call(relay, f"/metis-hub/{self.workspace}/sync-data.json", "GET")[0], "401 Unauthorized")
        self.assertEqual(self.call(relay, f"/metis-hub/{self.workspace}/sync-data.json", "GET", auth=target_auth)[0], "503 Service Unavailable")
        self.assertEqual(self.call(relay, "/super-productivity/sync-data.json", "GET")[0], "403 Forbidden")
        self.assertEqual(self.call(relay, "/metis-relay/register", body=json.dumps(self.registration).encode())[0], "409 Conflict")
        self.assertEqual(self.call(relay, "/metis-relay/register", body=json.dumps({**registration, "scope": {**scope, "revision": 2}}).encode())[0], "409 Conflict")
        reopened = PhoneRelay(folder, self.password, "Work")
        self.assertEqual(reopened.info()["scope"], scope)
        self.assertEqual(reopened.info()["password"], info["password"])
        self.assertEqual(self.call(reopened, "/super-productivity/sync-data.json", "GET")[0], "403 Forbidden")

    def test_target_credentials_are_isolated_and_cannot_register_or_access_legacy_data(self):
        targets = []
        for index, target_id in enumerate(("a" * 32, "b" * 32)):
            folder = self.root / str(index)
            folder.mkdir()
            relay = PhoneRelay(folder, self.password, "Work")
            registration = {"profile": "Work", "workspaceId": target_id,
                            "encryptKey": "k" * 43, "relaySecret": "s" * 43,
                            "scope": {"targetId": target_id, "revision": 1, "name": str(index),
                                      "projectIds": [str(index)], "pluginIds": []}}
            status, _, body = self.call(relay, "/metis-relay/register", body=json.dumps(registration).encode())
            self.assertEqual(status, "200 OK")
            info = json.loads(body)
            self.assertNotEqual(info["encryptKey"], registration["encryptKey"])
            self.assertNotEqual(info["relaySecret"], registration["relaySecret"])
            self.assertEqual(json.loads(self.call(relay, "/metis-relay/register", body=json.dumps(registration).encode())[2]), info)
            auth = "Basic " + base64.b64encode(("metis:" + info["password"]).encode()).decode()
            targets.append((relay, registration, info, auth))

        first, second = targets
        self.assertNotEqual(first[2]["password"], second[2]["password"])
        self.assertNotEqual(first[2]["encryptKey"], second[2]["encryptKey"])
        self.assertNotEqual(first[2]["relaySecret"], second[2]["relaySecret"])
        for own, other in (targets, reversed(targets)):
            relay, registration, info, auth = own
            other_relay, other_registration, _, _ = other
            path = f"/metis-hub/{registration['workspaceId']}/sync-state.json"
            self.assertEqual(self.call(relay, path, "GET", auth=auth)[0], "503 Service Unavailable")
            self.assertEqual(self.call(other_relay, "/metis-relay/status", "GET", auth=auth)[0], "403 Forbidden")
            other_path = f"/metis-hub/{other_registration['workspaceId']}/sync-state.json"
            self.assertEqual(self.call(other_relay, other_path, "GET", auth=auth)[0], "401 Unauthorized")
            self.assertEqual(self.call(other_relay, "/metis-relay/poll", auth="Bearer " + info["relaySecret"])[0], "403 Forbidden")
            self.assertEqual(self.call(relay, "/metis-relay/register", body=json.dumps(registration).encode(), auth=auth)[0], "403 Forbidden")
            self.assertEqual(self.call(relay, "/super-productivity/sync-data.json", "GET", auth=auth)[0], "403 Forbidden")
            public_info = json.loads(self.call(relay, "/metis-relay/status", "GET", auth=auth)[2])
            self.assertNotIn("relaySecret", public_info)
            self.assertEqual(public_info, {key: value for key, value in info.items() if key != "relaySecret"})

    def test_older_scoped_registration_gets_new_credentials_once(self):
        folder = self.root / "older"
        folder.mkdir()
        registration = {**self.registration, "scope": {
            "targetId": self.workspace, "revision": 1, "name": "Work PC",
            "projectIds": ["work"], "pluginIds": []}}
        (folder / "phone-workspace.json").write_text(json.dumps({
            key: value for key, value in registration.items() if key != "profile"}))
        relay = PhoneRelay(folder, self.password, "Work")
        self.assertNotEqual(relay.info()["encryptKey"], self.registration["encryptKey"])
        self.assertEqual(self.call(relay, "/metis-relay/poll", auth="Bearer " + self.secret)[0], "403 Forbidden")
        self.assertEqual(PhoneRelay(folder, self.password, "Work").info(), relay.info())
        self.assertEqual(self.call(relay, "/metis-relay/register", body=json.dumps(registration).encode())[0], "200 OK")

    def test_scoped_mailbox_is_persistent_role_bound_and_idempotent(self):
        folder = self.root / "mailbox"
        folder.mkdir()
        relay = PhoneRelay(folder, self.password, "Work")
        scope = {"targetId": self.workspace, "revision": 1, "name": "Work",
                 "projectIds": ["work"], "pluginIds": []}
        info = json.loads(self.call(relay, "/metis-relay/register", body=json.dumps({**self.registration, "scope": scope}).encode())[2])
        self.assertTrue(info["scopeTransportSupported"])
        self.assertFalse(info["scopeReady"])
        pc = "Basic " + base64.b64encode(("metis:" + info["password"]).encode()).decode()
        phone = "Bearer " + info["relaySecret"]
        ciphertext = base64.b64encode(b"encrypted scoped payload" * 3).decode()
        message = {"targetId": self.workspace, "revision": 1, "sequence": 1,
                   "messageId": hashlib.sha256(ciphertext.encode()).hexdigest(), "ciphertext": ciphertext}
        ack = {key: value for key, value in message.items() if key != "ciphertext"}
        prefix = f"/metis-scoped/{self.workspace}/1/"

        def request(relay, path, method, auth, payload=None):
            return self.call(relay, path, method, json.dumps(payload).encode() if payload is not None else b"", auth=auth)

        for direction, sender, receiver in (("phone-to-pc", phone, pc), ("pc-to-phone", pc, phone)):
            endpoint = prefix + direction
            self.assertEqual(request(relay, endpoint + "/message", "PUT", receiver, message)[0], "403 Forbidden")
            self.assertEqual(request(relay, endpoint + "/message", "PUT", self.basic, message)[0], "403 Forbidden")
            self.assertEqual(request(relay, endpoint + "/message", "PUT", sender, message)[0], "200 OK")
            self.assertEqual(request(relay, endpoint + "/message", "PUT", sender, message)[0], "200 OK")
            self.assertEqual(request(relay, endpoint + "/message", "GET", sender)[0], "403 Forbidden")
            self.assertEqual(request(relay, endpoint + "/ack", "POST", sender, ack)[0], "403 Forbidden")
            self.assertEqual(request(relay, endpoint + "/message", "PUT", sender, {**message, "sequence": 2})[0], "409 Conflict")
            self.assertEqual(request(relay, endpoint + "/ack", "POST", receiver, {**ack, "sequence": 2})[0], "409 Conflict")
            relay = PhoneRelay(folder, self.password, "Work")
            self.assertEqual(json.loads(request(relay, endpoint + "/message", "GET", receiver)[2])["value"], message)
            self.assertEqual(request(relay, endpoint + "/ack", "POST", receiver, ack)[0], "200 OK")
            self.assertEqual(request(relay, endpoint + "/ack", "POST", receiver, ack)[0], "200 OK")
            self.assertIsNone(json.loads(request(relay, endpoint + "/message", "GET", receiver)[2])["value"])
            self.assertEqual(json.loads(request(relay, endpoint + "/ack", "GET", sender)[2])["value"], ack)
            self.assertEqual(request(relay, endpoint + "/message", "PUT", sender, message)[0], "200 OK")
            self.assertIsNone(json.loads(request(relay, endpoint + "/message", "GET", receiver)[2])["value"])
        self.assertEqual(request(relay, f"/metis-scoped/{self.workspace}/2/phone-to-pc/message", "GET", pc)[0], "404 Not Found")
        self.assertEqual(request(relay, f"/metis-scoped/{'b' * 32}/1/phone-to-pc/message", "GET", pc)[0], "404 Not Found")
        self.assertEqual(request(relay, prefix + "phone-to-pc/message", "PUT", phone, {**message, "ciphertext": "altered"})[0], "400 Bad Request")

    def test_pc_offer_requires_a_selected_subset_and_binds_bootstrap_to_pc(self):
        folder = self.root / "pc-offer"
        folder.mkdir()
        relay = PhoneRelay(folder, self.password, "Work")
        scope = {"targetId": self.workspace, "revision": 1, "name": "Office",
                 "projectIds": ["work", "other"], "pluginIds": []}
        offer = {"scope": scope, "projects": [{"id": "work", "title": "Work"},
                                               {"id": "other", "title": "Other"}]}

        def post(path, data, auth=None):
            return self.call(relay, path, body=json.dumps(data).encode(), auth=auth)[0]

        self.assertEqual(post("/metis-scoped-setup", offer, "Bearer wrong"), "403 Forbidden")
        self.assertEqual(post("/metis-scoped-setup", offer), "200 OK")
        self.assertEqual(PhoneRelay(folder, self.password, "Work").info()["scopeOffer"]["scope"]["projectIds"], ["other", "work"])
        self.assertEqual(post("/metis-relay/register", self.registration), "409 Conflict")
        selection = {**scope, "projectIds": ["work"]}
        registration = {**self.registration, "scope": selection, "bootstrapSource": "pc"}
        self.assertEqual(post("/metis-relay/register", {**registration, "bootstrapSource": "phone"}), "409 Conflict")
        self.assertEqual(post("/metis-relay/register", {**registration, "scope": {**selection, "projectIds": ["unoffered"]}}), "409 Conflict")
        self.assertEqual(post("/metis-relay/register", {**registration, "scope": {**selection, "revision": 2}}), "409 Conflict")
        status, _, body = self.call(relay, "/metis-relay/register", body=json.dumps(registration).encode())
        self.assertEqual(status, "200 OK")
        info = json.loads(body)
        self.assertEqual(info["scope"], selection)
        self.assertEqual(info["bootstrapSource"], "pc")
        self.assertEqual(post("/metis-scoped-setup", offer), "409 Conflict")
        pc = "Basic " + base64.b64encode(("metis:" + info["password"]).encode()).decode()
        phone = "Bearer " + info["relaySecret"]
        self.assertEqual(self.call(relay, "/super-productivity/sync-data.json", "GET", auth=pc)[0], "403 Forbidden")
        self._check_bootstrap(relay, sender=pc, receiver=phone)

    def test_phone_source_bootstrap_retains_existing_registration_compatibility(self):
        folder = self.root / "phone-bootstrap"
        folder.mkdir()
        relay = PhoneRelay(folder, self.password, "Work")
        scope = {"targetId": self.workspace, "revision": 1, "name": "Phone share",
                 "projectIds": ["work"], "pluginIds": []}
        registration = {**self.registration, "scope": scope}
        self.assertEqual(self.call(relay, "/metis-relay/register", body=json.dumps({**registration, "bootstrapSource": "pc"}).encode())[0], "409 Conflict")
        status, _, body = self.call(relay, "/metis-relay/register", body=json.dumps(registration).encode())
        self.assertEqual(status, "200 OK")
        info = json.loads(body)
        self.assertEqual(info["bootstrapSource"], "phone")
        pc = "Basic " + base64.b64encode(("metis:" + info["password"]).encode()).decode()
        phone = "Bearer " + info["relaySecret"]
        self._check_bootstrap(relay, sender=phone, receiver=pc)

    def _check_bootstrap(self, relay, sender, receiver):
        endpoint = f"/metis-scoped/{self.workspace}/1/bootstrap"
        ciphertext = base64.b64encode(b"encrypted initial projection" * 3).decode()
        message = {"targetId": self.workspace, "revision": 1, "sequence": 1,
                   "messageId": hashlib.sha256(ciphertext.encode()).hexdigest(), "ciphertext": ciphertext}
        ack = {key: value for key, value in message.items() if key != "ciphertext"}

        def request(path, method, auth, payload=None):
            return self.call(relay, path, method, json.dumps(payload).encode() if payload is not None else b"", auth=auth)

        self.assertEqual(request(endpoint + "/message", "PUT", receiver, message)[0], "403 Forbidden")
        self.assertEqual(request(endpoint + "/message", "PUT", sender, {**message, "sequence": 2})[0], "400 Bad Request")
        self.assertEqual(request(endpoint + "/message", "PUT", sender, message)[0], "200 OK")
        self.assertFalse(relay.info()["scopeReady"])
        self.assertEqual(request(endpoint + "/message", "GET", sender)[0], "403 Forbidden")
        self.assertEqual(json.loads(request(endpoint + "/message", "GET", receiver)[2])["value"], message)
        self.assertEqual(request(endpoint.replace("/1/", "/2/") + "/message", "GET", receiver)[0], "404 Not Found")
        self.assertEqual(request(endpoint + "/ack", "POST", sender, ack)[0], "403 Forbidden")
        self.assertEqual(request(endpoint + "/ack", "POST", receiver, ack)[0], "200 OK")
        self.assertTrue(relay.info()["scopeReady"])
        self.assertEqual(json.loads(request(endpoint + "/ack", "GET", sender)[2])["value"], ack)
        self.assertIsNone(json.loads(request(endpoint + "/message", "GET", receiver)[2])["value"])

    def test_two_hosts_forward_to_one_workspace_with_conditional_writes(self):
        home, office = self.register("home"), self.register("office")
        store = {}
        path = "/metis-hub/" + self.workspace + "/super-productivity/sync-data.json"
        auth = "Bearer " + self.secret

        def exchange(relay, method, value=b"", revision=""):
            # Establish the phone's polling session, then issue a WebDAV request.
            relay.last_poll = __import__("time").monotonic()
            result = []
            worker = threading.Thread(target=lambda: result.append(self.call(
                relay, path, method, value, HTTP_IF_MATCH=revision)))
            worker.start()
            request = json.loads(self.call(relay, "/metis-relay/poll", auth=auth)[2])
            self.assertEqual(request["path"], path)
            if method == "PUT":
                current = store.get(path)
                if revision and revision != (current[0] if current else ""):
                    response = {"status": 412}
                else:
                    self.assertEqual(request["headers"]["if-match"], revision)
                    store[path] = ('"' + str(len(value)) + '"', base64.b64decode(request["body"]))
                    response = {"status": 201}
            else:
                tag, data = store[path]
                response = {"status": 200, "headers": {"ETag": tag}, "body": base64.b64encode(data).decode()}
            self.call(relay, "/metis-relay/complete", body=json.dumps({"id": request["id"], **response}).encode(), auth=auth)
            worker.join(5)
            self.assertFalse(worker.is_alive())
            return result[0]

        self.assertEqual(exchange(home, "PUT", b"home")[0], "201 Created")
        self.assertEqual(exchange(office, "GET")[2], b"home")
        self.assertEqual(exchange(office, "PUT", b"office", '"4"')[0], "201 Created")
        self.assertEqual(exchange(home, "PUT", b"stale", '"4"')[0], "412 Precondition Failed")
        self.assertEqual(exchange(home, "GET")[2], b"office")


if __name__ == "__main__":
    unittest.main()
