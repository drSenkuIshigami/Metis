import base64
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
        self.assertFalse(json.loads(body)["scopeReady"])
        self.assertEqual(self.call(relay, f"/metis-hub/{self.workspace}/sync-data.json", "GET")[0], "503 Service Unavailable")
        self.assertEqual(self.call(relay, "/super-productivity/sync-data.json", "GET")[0], "403 Forbidden")
        self.assertEqual(self.call(relay, "/metis-relay/register", body=json.dumps(self.registration).encode())[0], "409 Conflict")
        self.assertEqual(self.call(relay, "/metis-relay/register", body=json.dumps({**registration, "scope": {**scope, "revision": 2}}).encode())[0], "409 Conflict")
        reopened = PhoneRelay(folder, self.password, "Work")
        self.assertEqual(reopened.info()["scope"], scope)
        self.assertEqual(self.call(reopened, "/super-productivity/sync-data.json", "GET")[0], "403 Forbidden")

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
