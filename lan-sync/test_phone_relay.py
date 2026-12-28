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

    def test_scoped_presence_requires_a_recent_authenticated_phone_request(self):
        relay = PhoneRelay(self.root, self.password, "Work")
        scope = {"targetId": self.workspace, "name": "Work", "revision": 1,
                 "projectIds": ["work"], "pluginIds": []}
        payload = json.dumps({**self.registration, "scope": scope}).encode()
        info = json.loads(self.call(relay, "/metis-relay/register", body=payload)[2])
        self.assertTrue(info["phoneOnline"])
        relay = PhoneRelay(self.root, self.password, "Work")
        def online():
            return json.loads(self.call(relay, "/metis-relay/targets", body=b"{}")[2])["targets"][0]["phoneOnline"]
        self.assertFalse(online())
        self.call(relay, "/metis-relay/status", "GET", auth="Bearer wrong")
        self.assertFalse(online())
        self.call(relay, "/metis-relay/status", "GET", auth="Bearer " + info["relaySecret"])
        self.assertTrue(online())
        relay.scoped_activity[self.workspace, 1] -= 31
        self.assertFalse(online())

    def test_phone_device_id_is_separate_from_workspace_and_survives_restart(self):
        device_id = "c" * 32
        relay = PhoneRelay(self.root, self.password, "Work")
        for invalid in ("", "bad", 1):
            body = {**self.registration, "phoneDeviceId": invalid}
            self.assertEqual(self.call(relay, "/metis-relay/register", body=json.dumps(body).encode())[0], "400 Bad Request")
        body = {**self.registration, "phoneDeviceId": device_id}
        self.assertEqual(self.call(relay, "/metis-relay/register", body=json.dumps(body).encode())[0], "200 OK")
        info = PhoneRelay(self.root, self.password, "Work").info()
        self.assertEqual(info["phoneDeviceId"], device_id)
        self.assertEqual(info["workspaceId"], self.workspace)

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

    def test_info_and_offer_cleanup_are_lock_safe(self):
        folder = self.root / "lock-safe"
        folder.mkdir()
        relay = PhoneRelay(folder, self.password, "Work")
        scope = {"targetId": self.workspace, "revision": 1, "name": "Work only",
                 "projectIds": ["work"], "pluginIds": []}
        offer = {"scope": scope, "projects": [{"id": "work", "title": "Work"}]}
        self.assertEqual(self.call(relay, "/metis-scoped-setup", "POST", json.dumps(offer).encode())[0], "200 OK")
        with relay.lock:
            self.assertEqual(relay.info()["scopeOffer"]["scope"]["projectIds"], ["work"])
        self.assertEqual(self.call(relay, "/metis-scoped-setup", "DELETE")[0], "200 OK")
        self.assertNotIn("scopeOffer", relay.info())
        registration = {**self.registration, "scope": scope}
        with relay.lock:
            status, _, body = self.call(relay, "/metis-relay/register", body=json.dumps(registration).encode())
        self.assertEqual(status, "200 OK")
        self.assertFalse(json.loads(body)["scopeReady"])
        self.assertEqual(self.call(relay, "/metis-scoped-setup", "DELETE")[0], "200 OK")

    def test_scope_revision_blocks_pending_and_revokes_old_revision(self):
        folder = self.root / "revise-scope"
        folder.mkdir()
        relay = PhoneRelay(folder, self.password, "Work")
        scope_v1 = {"targetId": self.workspace, "revision": 1, "name": "Work",
                    "projectIds": ["work"], "pluginIds": []}
        status, _, body = self.call(
            relay, "/metis-relay/register",
            body=json.dumps({**self.registration, "scope": scope_v1}).encode(),
        )
        self.assertEqual(status, "200 OK")
        info = json.loads(body)
        pc = "Basic " + base64.b64encode(("metis:" + info["password"]).encode()).decode()
        phone = "Bearer " + info["relaySecret"]
        ciphertext = base64.b64encode(b"encrypted pending delivery" * 3).decode()
        msg = {"targetId": self.workspace, "revision": 1, "sequence": 1,
               "messageId": hashlib.sha256(ciphertext.encode()).hexdigest(), "ciphertext": ciphertext}
        ack = {k: v for k, v in msg.items() if k != "ciphertext"}
        self.assertEqual(self.call(relay, f"/metis-scoped/{self.workspace}/1/pc-to-phone/message", "PUT", json.dumps(msg).encode(), auth=pc)[0], "200 OK")
        scope_v2 = {**scope_v1, "revision": 2, "projectIds": ["team", "work"], "pluginIds": ["habits"]}
        # Pending unacknowledged delivery blocks revision change
        self.assertEqual(self.call(relay, "/metis-relay/revise", body=json.dumps({"scope": scope_v2}).encode())[0], "409 Conflict")
        # Restricted PC credential cannot revise scope
        self.assertEqual(self.call(relay, "/metis-relay/revise", body=json.dumps({"scope": scope_v2}).encode(), auth=pc)[0], "403 Forbidden")
        # Acknowledge pending delivery, then advance revision
        self.assertEqual(self.call(relay, f"/metis-scoped/{self.workspace}/1/pc-to-phone/ack", "POST", json.dumps(ack).encode(), auth=phone)[0], "200 OK")
        # Non-sequential jump rejected
        self.assertEqual(self.call(relay, "/metis-relay/revise", body=json.dumps({"scope": {**scope_v2, "revision": 3}}).encode())[0], "409 Conflict")
        status, _, body = self.call(relay, "/metis-relay/revise", body=json.dumps({"scope": scope_v2}).encode())
        self.assertEqual(status, "200 OK")
        revised = json.loads(body)
        self.assertEqual(revised["scope"], scope_v2)
        self.assertFalse(revised["scopeReady"])
        # Old revision route is immediately revoked; new revision route is active
        self.assertEqual(self.call(relay, f"/metis-scoped/{self.workspace}/1/pc-to-phone/message", "GET", auth=phone)[0], "404 Not Found")
        self.assertEqual(self.call(relay, f"/metis-scoped/{self.workspace}/2/pc-to-phone/message", "GET", auth=phone)[0], "200 OK")

    def test_relay_auth_status_returns_scope_without_secrets(self):
        folder = self.root / "status-bearer"
        folder.mkdir()
        relay = PhoneRelay(folder, self.password, "Work")
        scope = {"targetId": self.workspace, "revision": 1, "name": "Work",
                 "projectIds": ["work"], "pluginIds": []}
        status, _, body = self.call(
            relay, "/metis-relay/register",
            body=json.dumps({**self.registration, "scope": scope}).encode(),
        )
        self.assertEqual(status, "200 OK")
        phone = "Bearer " + json.loads(body)["relaySecret"]
        st, _, status_body = self.call(relay, "/metis-relay/status", "GET", auth=phone)
        self.assertEqual(st, "200 OK")
        info = json.loads(status_body)
        self.assertEqual(info["scope"], scope)
        self.assertNotIn("password", info)
        self.assertNotIn("relaySecret", info)

    def test_multiple_scoped_targets_isolated_in_one_profile(self):
        folder = self.root / "multi-targets"
        folder.mkdir()
        relay = PhoneRelay(folder, self.password, "Work")
        id_a = "1" * 32
        id_b = "2" * 32
        scope_a = {"targetId": id_a, "revision": 1, "name": "Work Laptop", "projectIds": ["work"], "pluginIds": []}
        scope_b = {"targetId": id_b, "revision": 1, "name": "Personal Phone", "projectIds": ["personal", "work"], "pluginIds": ["habits"]}
        reg_a = {**self.registration, "workspaceId": id_a, "scope": scope_a}
        reg_b = {**self.registration, "workspaceId": id_b, "scope": scope_b}
        st_a, _, body_a = self.call(relay, "/metis-relay/register", body=json.dumps(reg_a).encode())
        st_b, _, body_b = self.call(relay, "/metis-relay/register", body=json.dumps(reg_b).encode())
        self.assertEqual((st_a, st_b), ("200 OK", "200 OK"))
        info_a, info_b = json.loads(body_a), json.loads(body_b)
        self.assertNotEqual(info_a["password"], info_b["password"])
        self.assertNotEqual(info_a["encryptKey"], info_b["encryptKey"])
        self.assertNotEqual(info_a["relaySecret"], info_b["relaySecret"])
        # Listing targets requires master auth and returns both
        self.assertEqual(self.call(relay, "/metis-relay/targets", "POST", b"{}", auth="Bearer " + info_a["relaySecret"])[0], "403 Forbidden")
        st_list, _, list_body = self.call(relay, "/metis-relay/targets", "POST", b"{}")
        self.assertEqual(st_list, "200 OK")
        listed = json.loads(list_body)["targets"]
        self.assertTrue(all("relaySecret" not in target for target in listed))
        self.assertEqual({t["scope"]["targetId"] for t in listed}, {id_a, id_b})
        # Target A cannot read Target B's mailbox
        bearer_a = "Bearer " + info_a["relaySecret"]
        self.assertEqual(self.call(relay, f"/metis-scoped/{id_b}/1/pc-to-phone/message", "GET", auth=bearer_a)[0], "403 Forbidden")
        # Bearer status returns ONLY that target's scope
        st_sa, _, sa_body = self.call(relay, "/metis-relay/status", "GET", auth=bearer_a)
        self.assertEqual(st_sa, "200 OK")
        self.assertEqual(json.loads(sa_body)["scope"], scope_a)
        self.assertNotIn("password", json.loads(sa_body))

    def test_revise_records_previous_scope_multiple_revs_and_revoke(self):
        folder = self.root / "revise-and-revoke"
        folder.mkdir()
        relay = PhoneRelay(folder, self.password, "Work")
        id_a, id_b = "3" * 32, "4" * 32
        s1 = {"targetId": id_a, "revision": 1, "name": "Laptop", "projectIds": ["team", "work"], "pluginIds": ["habits"]}
        s2 = {**s1, "revision": 2, "projectIds": ["work"], "pluginIds": []}
        s3 = {**s1, "revision": 3, "projectIds": ["team", "work"], "pluginIds": ["habits"]}
        sb = {"targetId": id_b, "revision": 1, "name": "Tablet", "projectIds": ["work"], "pluginIds": []}
        _, _, ba = self.call(relay, "/metis-relay/register", body=json.dumps({**self.registration, "workspaceId": id_a, "scope": s1}).encode())
        _, _, bb = self.call(relay, "/metis-relay/register", body=json.dumps({**self.registration, "workspaceId": id_b, "scope": sb}).encode())
        info_a, info_b = json.loads(ba), json.loads(bb)
        bearer_a = "Bearer " + info_a["relaySecret"]
        bearer_b = "Bearer " + info_b["relaySecret"]
        self.assertEqual(self.call(relay, "/metis-relay/revise", body=json.dumps({"scope": s2}).encode())[0], "200 OK")
        st_r3, _, body_r3 = self.call(relay, "/metis-relay/revise", body=json.dumps({"scope": s3}).encode())
        self.assertEqual(st_r3, "200 OK")
        r3 = json.loads(body_r3)
        self.assertEqual(r3["previousScope"], s2)
        self.assertEqual(r3["scope"], s3)
        # Offline phone polling Bearer status sees rev 3 directly
        st_sa, _, sa_body = self.call(relay, "/metis-relay/status", "GET", auth=bearer_a)
        self.assertEqual(st_sa, "200 OK")
        self.assertEqual(json.loads(sa_body)["scope"]["revision"], 3)
        # Revoking Target A immediately blocks A while Target B stays active
        self.assertEqual(self.call(relay, "/metis-relay/targets/revoke", body=json.dumps({"targetId": id_a}).encode())[0], "200 OK")
        rev_st, _, rev_body = self.call(relay, "/metis-relay/status", "GET", auth=bearer_a)
        self.assertEqual(rev_st, "403 Forbidden")
        self.assertTrue(json.loads(rev_body)["revoked"])
        self.assertEqual(self.call(relay, f"/metis-scoped/{id_a}/3/pc-to-phone/message", "GET", auth=bearer_a)[0], "404 Not Found")
        self.assertEqual(self.call(relay, f"/metis-scoped/{id_b}/1/pc-to-phone/message", "GET", auth=bearer_b)[0], "200 OK")

    def test_phone_bearer_can_revise_only_its_own_target_without_secrets(self):
        folder = self.root / "phone-revise"
        folder.mkdir()
        relay = PhoneRelay(folder, self.password, "Work")
        id_a, id_b = "6" * 32, "7" * 32
        sa = {"targetId": id_a, "revision": 1, "name": "WorkPC", "projectIds": ["work"], "pluginIds": []}
        sb = {"targetId": id_b, "revision": 1, "name": "Tablet", "projectIds": ["team"], "pluginIds": []}
        _, _, ba = self.call(relay, "/metis-relay/register", body=json.dumps({**self.registration, "workspaceId": id_a, "scope": sa}).encode())
        _, _, bb = self.call(relay, "/metis-relay/register", body=json.dumps({**self.registration, "workspaceId": id_b, "scope": sb}).encode())
        bearer_a = "Bearer " + json.loads(ba)["relaySecret"]
        # Target A can revise its own scope, receives no password/relaySecret back
        sa2 = {**sa, "revision": 2, "projectIds": ["clients", "work"], "pluginIds": ["doc-mode"]}
        st_ok, _, body_ok = self.call(relay, "/metis-relay/revise", body=json.dumps({"scope": sa2}).encode(), auth=bearer_a)
        self.assertEqual(st_ok, "200 OK")
        parsed = json.loads(body_ok)
        self.assertEqual(parsed["scope"], sa2)
        self.assertNotIn("password", parsed)
        self.assertNotIn("relaySecret", parsed)
        # A retry must expose exactly the same fields as the original response.
        retry = json.dumps({"scope": sa2}).encode()
        status, _, repeated = self.call(relay, "/metis-relay/revise", body=retry, auth=bearer_a)
        self.assertEqual(status, "200 OK")
        self.assertEqual(set(json.loads(repeated)), set(parsed))
        self.assertNotIn("password", json.loads(repeated))
        self.assertNotIn("encryptKey", json.loads(repeated))
        self.assertNotIn("encryptKey", parsed)
        status, _, owner = self.call(relay, "/metis-relay/revise", body=retry)
        self.assertEqual(status, "200 OK")
        self.assertEqual(json.loads(owner)["password"], json.loads(ba)["password"])
        self.assertEqual(json.loads(owner)["encryptKey"], json.loads(ba)["encryptKey"])
        # Target A cannot revise Target B
        sb2 = {**sb, "revision": 2, "projectIds": ["work"]}
        self.assertEqual(self.call(relay, "/metis-relay/revise", body=json.dumps({"scope": sb2}).encode(), auth=bearer_a)[0], "403 Forbidden")

    def test_detach_full_profile_workspace_enables_scoped_offers(self):
        folder = self.root / "detach-workspace"
        folder.mkdir()
        relay = PhoneRelay(folder, self.password, "Work")
        self.assertEqual(self.call(relay, "/metis-relay/register", body=json.dumps(self.registration).encode())[0], "200 OK")
        offer = {
            "scope": {"targetId": "5" * 32, "revision": 1, "name": "Phone", "projectIds": ["work"], "pluginIds": []},
            "projects": [{"id": "work", "title": "Work"}],
        }
        # Full-profile workspace blocks scoped offers until detached
        self.assertEqual(self.call(relay, "/metis-scoped-setup", body=json.dumps(offer).encode())[0], "409 Conflict")
        # Unauthorized caller cannot detach
        self.assertEqual(self.call(relay, "/metis-relay/detach-workspace", body=b"{}", auth="Bearer wrong")[0], "403 Forbidden")
        # Master detaches and preserves a backup file
        st, _, body = self.call(relay, "/metis-relay/detach-workspace", body=b"{}")
        self.assertEqual(st, "200 OK")
        info = json.loads(body)
        self.assertNotIn("workspaceId", info)
        self.assertTrue(info["scopeTransportSupported"])
        self.assertFalse((folder / "phone-workspace.json").exists())
        self.assertTrue(list(folder.glob("phone-workspace.backup-*.json")))
        # Scoped offers now succeed
        self.assertEqual(self.call(relay, "/metis-scoped-setup", body=json.dumps(offer).encode())[0], "200 OK")

    def test_first_full_sync_can_arrive_before_android_starts_polling(self):
        relay = self.register("first-sync")
        status_path = "/metis-relay/status"
        self.assertEqual(json.loads(self.call(relay, status_path, "GET")[2])["phoneRelayStatus"], "starting")
        path = f"/metis-hub/{self.workspace}/super-productivity/sync-data.json"
        result = []
        worker = threading.Thread(target=lambda: result.append(self.call(relay, path, "GET")))
        worker.start()
        # Reproduce the delay between the registration response and Android's first poll.
        worker.join(0.1)
        self.assertTrue(worker.is_alive(), "The first DAV request returned before Android started polling")
        auth = "Bearer " + self.secret
        request = json.loads(self.call(relay, "/metis-relay/poll", auth=auth)[2])
        self.assertEqual(request["path"], path)
        self.call(relay, "/metis-relay/complete", body=json.dumps({"id": request["id"], "status": 404}).encode(), auth=auth)
        worker.join(3)
        self.assertFalse(worker.is_alive())
        self.assertEqual(result[0][0], "404 Not Found")
        self.assertEqual(json.loads(self.call(relay, status_path, "GET")[2])["phoneRelayStatus"], "ready")
        relay.last_poll -= 10
        self.assertEqual(json.loads(self.call(relay, status_path, "GET")[2])["phoneRelayStatus"], "ready")
        relay.last_poll -= 15
        status, _, error = self.call(relay, path, "GET")
        self.assertEqual(status, "503 Service Unavailable")
        self.assertEqual(json.loads(error), {"reason": "offline"})
        self.assertEqual(json.loads(self.call(relay, status_path, "GET")[2])["phoneRelayStatus"], "offline")
        relay.last_poll += 25
        self.assertEqual(json.loads(self.call(relay, status_path, "GET")[2])["phoneRelayStatus"], "ready")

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


    def test_offer_token_is_scoped_expiring_and_supports_idempotent_retry(self):
        import hashlib, time
        folder = self.root / "offer-token"
        folder.mkdir()
        relay = PhoneRelay(folder, self.password, "Work")
        scope = {
            "targetId": "f" * 32,
            "name": "Office",
            "revision": 1,
            "projectIds": ["work"],
            "pluginIds": [],
        }
        status, _, body = self.call(
            relay,
            "/metis-scoped-setup",
            body=json.dumps({"scope": scope, "projects": [{"id": "work", "title": "Work"}]}).encode(),
        )
        self.assertEqual(status, "200 OK")
        # Public info/setup response must never leak the internal offerToken.
        self.assertNotIn("offerToken", json.loads(body)["scopeOffer"])
        self.assertNotIn("offerToken", relay.info()["scopeOffer"])
        public_offer, offer_token = relay.get_pair_offer()
        self.assertEqual(public_offer["scope"], scope)
        self.assertIsInstance(offer_token, str)
        self.assertGreaterEqual(len(offer_token), 32)
        offer_auth = "Basic " + base64.b64encode(("metis:" + offer_token).encode()).decode()

        # Cannot use offerToken for admin endpoints or full-profile registration.
        self.assertEqual(self.call(relay, "/metis-relay/targets", auth=offer_auth)[0], "403 Forbidden")
        self.assertEqual(self.call(relay, "/metis-relay/status", "GET", auth=offer_auth)[0], "403 Forbidden")
        self.assertEqual(
            self.call(relay, "/metis-relay/register", body=json.dumps(self.registration).encode(), auth=offer_auth)[0],
            "403 Forbidden",
        )

        # Cannot use offerToken for a different targetId.
        wrong_scope = {**scope, "targetId": "e" * 32}
        wrong_reg = {**self.registration, "workspaceId": "e" * 32, "scope": wrong_scope, "bootstrapSource": "pc"}
        self.assertEqual(
            self.call(relay, "/metis-relay/register", body=json.dumps(wrong_reg).encode(), auth=offer_auth)[0],
            "403 Forbidden",
        )

        # Valid registration consumes offer file and returns target secrets, without exposing offerTokenHash.
        valid_reg = {**self.registration, "workspaceId": scope["targetId"], "scope": scope, "bootstrapSource": "pc"}
        status, _, reg_body = self.call(
            relay, "/metis-relay/register", body=json.dumps(valid_reg).encode(), auth=offer_auth
        )
        self.assertEqual(status, "200 OK")
        registered = json.loads(reg_body)
        self.assertNotIn("offerTokenHash", registered)
        self.assertNotIn("offerTokenExpiresAt", registered)
        self.assertEqual(
            relay.targets[scope["targetId"]]["offerTokenHash"],
            hashlib.sha256(offer_token.encode("utf-8")).hexdigest(),
        )
        self.assertIsNone(relay.get_pair_offer()[0])

        # Idempotent retry with the same offerToken succeeds within TTL, fails after TTL.
        retry_status, _, retry_body = self.call(
            relay, "/metis-relay/register", body=json.dumps(valid_reg).encode(), auth=offer_auth
        )
        self.assertEqual(retry_status, "200 OK")
        self.assertEqual(json.loads(retry_body)["password"], registered["password"])

        relay.targets[scope["targetId"]]["offerTokenExpiresAt"] = time.time() - 5
        relay.save_targets()
        self.assertEqual(
            self.call(relay, "/metis-relay/register", body=json.dumps(valid_reg).encode(), auth=offer_auth)[0],
            "403 Forbidden",
        )

        # Expired unconsumed offer cannot be served or registered.
        scope2 = {**scope, "targetId": "d" * 32}
        self.assertEqual(
            self.call(
                relay,
                "/metis-scoped-setup",
                body=json.dumps({"scope": scope2, "projects": [{"id": "work", "title": "Work"}]}).encode(),
            )[0],
            "200 OK",
        )
        stored = json.loads(relay.offer_path.read_text(encoding="utf-8"))
        expired_token = stored["offerToken"]
        stored["offerExpiresAt"] = time.time() - 10
        relay.offer_path.write_text(json.dumps(stored), encoding="utf-8")
        self.assertNotIn("scopeOffer", relay.info())
        self.assertEqual(relay.get_pair_offer(), (None, None))
        expired_auth = "Basic " + base64.b64encode(("metis:" + expired_token).encode()).decode()
        reg2 = {**self.registration, "workspaceId": scope2["targetId"], "scope": scope2, "bootstrapSource": "pc"}
        self.assertEqual(
            self.call(relay, "/metis-relay/register", body=json.dumps(reg2).encode(), auth=expired_auth)[0],
            "403 Forbidden",
        )

    def test_mailbox_cleanup_removes_stale_and_revoked_but_preserves_pending(self):
        import hashlib
        from scoped_mailbox import ScopedMailbox, cleanup_target_mailboxes
        folder = self.root / "mailbox-cleanup"
        folder.mkdir()
        relay = PhoneRelay(folder, self.password, "Work")
        tid = "c" * 32
        s1 = {"targetId": tid, "name": "Laptop", "revision": 1, "projectIds": ["work"], "pluginIds": []}
        s2 = {**s1, "revision": 2, "projectIds": ["other", "work"]}
        status, _, body = self.call(
            relay,
            "/metis-relay/register",
            body=json.dumps({**self.registration, "workspaceId": tid, "scope": s1}).encode(),
        )
        self.assertEqual(status, "200 OK")
        info = json.loads(body)
        pc = "Basic " + base64.b64encode(("metis:" + info["password"]).encode()).decode()
        phone = "Bearer " + info["relaySecret"]
        ct = base64.b64encode(b"x" * 64).decode()
        msg = {
            "targetId": tid,
            "revision": 1,
            "sequence": 1,
            "messageId": hashlib.sha256(ct.encode("utf-8")).hexdigest(),
            "ciphertext": ct,
        }
        # Publish and acknowledge rev 1 bootstrap so rev 1 dir exists with no pending delivery.
        self.assertEqual(
            self.call(relay, f"/metis-scoped/{tid}/1/bootstrap/message", "PUT", json.dumps(msg).encode(), phone)[0],
            "200 OK",
        )
        ack = {k: v for k, v in msg.items() if k != "ciphertext"}
        self.assertEqual(
            self.call(relay, f"/metis-scoped/{tid}/1/bootstrap/ack", "POST", json.dumps(ack).encode(), pc)[0],
            "200 OK",
        )
        rev1_dir = folder / "scoped-mailboxes" / tid / "1"
        self.assertTrue(rev1_dir.exists())

        # Revise to rev 2: rev 1 directory (no pending) should be cleaned up.
        self.assertEqual(
            self.call(relay, "/metis-relay/revise", body=json.dumps({"scope": s2}).encode())[0],
            "200 OK",
        )
        self.assertFalse(rev1_dir.exists())

        # Create a pending delivery in rev 2, then revoke: pending rev 2 dir must be preserved.
        msg2 = {**msg, "revision": 2}
        self.assertEqual(
            self.call(relay, f"/metis-scoped/{tid}/2/bootstrap/message", "PUT", json.dumps(msg2).encode(), phone)[0],
            "200 OK",
        )
        rev2_dir = folder / "scoped-mailboxes" / tid / "2"
        self.assertTrue(rev2_dir.exists())
        self.assertEqual(
            self.call(relay, "/metis-relay/targets/revoke", body=json.dumps({"targetId": tid}).encode())[0],
            "200 OK",
        )
        self.assertTrue(rev2_dir.exists())

        # Once acknowledged, cleanup removes rev 2 and empty target dir.
        ScopedMailbox(folder, tid, 2, "bootstrap").acknowledge({k: v for k, v in msg2.items() if k != "ciphertext"})
        self.assertEqual(cleanup_target_mailboxes(folder, tid), [2])
        self.assertFalse(rev2_dir.exists())
        self.assertFalse((folder / "scoped-mailboxes" / tid).exists())

if __name__ == "__main__":
    unittest.main()
