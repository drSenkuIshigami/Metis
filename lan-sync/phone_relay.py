"""Reverse relay for one phone-owned workspace over an authenticated LAN host.

The existing local WebDAV store remains available on its original paths. A
separate workspace path is served only by the paired phone, never by a second
independent copy of the sync files.
"""

import base64
import json
import os
import queue
import re
import secrets
import threading
import time
from pathlib import Path
from target_scope import normalize_scope
from scoped_mailbox import ScopedMailbox, MailboxConflict


MAX_BODY = 110 * 1024 * 1024
MAX_MESSAGE = 150 * 1024 * 1024
METHODS = {"GET", "HEAD", "PUT", "DELETE", "MKCOL", "PROPFIND"}


class PhoneRelay:
    def __init__(self, state: Path, password: str, profile: str):
        self.path = state / "phone-workspace.json"
        self.state = state
        self.offer_path = state / "scoped-offer.json"
        self.password = password
        self.profile = profile
        self.registration = json.loads(self.path.read_text()) if self.path.exists() else None
        self.requests = queue.Queue(maxsize=8)
        self.pending = {}
        self.lock = threading.Lock()
        self.last_poll = 0.0
        # Existing restricted registrations predate independent DAV credentials.
        if self.registration and "scope" in self.registration and "targetPassword" not in self.registration:
            self.registration = {**self.registration, "targetPassword": secrets.token_urlsafe(32),
                                 "encryptKey": secrets.token_urlsafe(32), "relaySecret": secrets.token_urlsafe(32)}
            self.save_registration(self.registration)
        if self.registration and "scope" in self.registration and "bootstrapSource" not in self.registration:
            self.registration["bootstrapSource"] = "phone"
            self.save_registration(self.registration)

    def save_registration(self, registration):
        temporary = self.path.with_suffix(".tmp")
        with temporary.open("w", encoding="utf-8") as output:
            json.dump(registration, output)
            output.flush()
            os.fsync(output.fileno())
        temporary.replace(self.path)

    def info(self):
        if not self.registration:
            info = {"hubSupported": True, "scopeTransportSupported": True}
            if self.offer_path.exists():
                info["scopeOffer"] = json.loads(self.offer_path.read_text(encoding="utf-8"))
            return info
        info = {"hubSupported": True, "workspaceId": self.registration["workspaceId"],
                "encryptKey": self.registration["encryptKey"]}
        if "scope" in self.registration:
            info["scope"] = self.registration["scope"]
            scope = self.registration["scope"]
            info["scopeReady"] = ScopedMailbox(self.state, scope["targetId"], scope["revision"], "bootstrap").acknowledgement() is not None
            info["scopeTransportSupported"] = True
            info["bootstrapSource"] = self.registration["bootstrapSource"]
            info["password"] = self.registration["targetPassword"]
        return info

    def basic_auth(self, environ):
        expected = "Basic " + base64.b64encode(("metis:" + self.password).encode()).decode()
        return secrets.compare_digest(environ.get("HTTP_AUTHORIZATION", ""), expected)

    def target_auth(self, environ):
        if self.registration and "scope" in self.registration:
            expected = "Basic " + base64.b64encode(("metis:" + self.registration["targetPassword"]).encode()).decode()
            return secrets.compare_digest(environ.get("HTTP_AUTHORIZATION", ""), expected)
        return self.basic_auth(environ)

    def relay_auth(self, environ):
        return self.registration and secrets.compare_digest(
            environ.get("HTTP_AUTHORIZATION", ""), "Bearer " + self.registration["relaySecret"])

    @staticmethod
    def read_body(environ, limit):
        length = int(environ.get("CONTENT_LENGTH") or "0")
        if not 0 <= length <= limit:
            raise ValueError("Invalid request size")
        body = environ["wsgi.input"].read(length)
        if len(body) != length:
            raise ValueError("Incomplete request body")
        return body

    @staticmethod
    def response(start_response, status, payload=None, headers=None, body=None):
        if body is None:
            body = json.dumps(payload).encode() if payload is not None else b""
        response_headers = list(headers or [])
        if payload is not None:
            response_headers.append(("Content-Type", "application/json"))
        response_headers.extend([("Content-Length", str(len(body))), ("Cache-Control", "no-store"),
                                 ("Access-Control-Allow-Origin", "null"),
                                 ("Access-Control-Allow-Headers", "Authorization, Content-Type, Depth, If-Match, If-None-Match, Cache-Control, Pragma"),
                                 ("Access-Control-Allow-Methods", "OPTIONS, GET, HEAD, PUT, POST, DELETE, MKCOL, PROPFIND"),
                                 ("Access-Control-Expose-Headers", "ETag, Last-Modified, DAV")])
        start_response(status, response_headers)
        return [body]

    def register(self, environ, start_response):
        if not self.basic_auth(environ):
            return self.response(start_response, "403 Forbidden")
        body = json.loads(self.read_body(environ, 8192))
        if (not isinstance(body, dict) or body.get("profile", "").casefold() != self.profile.casefold() or
                not re.fullmatch(r"[a-f0-9]{32}", body.get("workspaceId", "")) or
                not all(re.fullmatch(r"[A-Za-z0-9_-]{40,128}", body.get(key, ""))
                        for key in ("encryptKey", "relaySecret"))):
            return self.response(start_response, "400 Bad Request")
        registration = {key: body[key] for key in ("workspaceId", "encryptKey", "relaySecret")}
        if "scope" in body:
            scope = normalize_scope(body["scope"])
            if registration["workspaceId"] != scope["targetId"]:
                return self.response(start_response, "400 Bad Request")
            registration["scope"] = scope
            source = body.get("bootstrapSource", "phone")
            if source not in ("phone", "pc"):
                return self.response(start_response, "400 Bad Request")
            registration["bootstrapSource"] = source
        with self.lock:
            if self.registration is None and "scope" in registration:
                offer = json.loads(self.offer_path.read_text(encoding="utf-8")) if self.offer_path.exists() else None
                if offer:
                    proposed = offer["scope"]
                    scope = registration["scope"]
                    if (registration["bootstrapSource"] != "pc" or scope["targetId"] != proposed["targetId"] or
                            scope["revision"] != proposed["revision"] or not scope["projectIds"] or
                            not set(scope["projectIds"]).issubset(proposed["projectIds"]) or scope["pluginIds"]):
                        return self.response(start_response, "409 Conflict")
                elif registration["bootstrapSource"] != "phone":
                    return self.response(start_response, "409 Conflict")
            elif self.registration is None and self.offer_path.exists():
                return self.response(start_response, "409 Conflict")
            existing = None if self.registration is None else {
                key: value for key, value in self.registration.items() if key != "targetPassword"
            }
            if existing and "scope" in existing and "scope" in registration:
                # The host provisions the restricted target key; a caller-supplied
                # full-profile key must never become the target's key.
                registration["encryptKey"] = existing["encryptKey"]
                registration["relaySecret"] = existing["relaySecret"]
            if existing is not None and existing != registration:
                return self.response(start_response, "409 Conflict")
            if self.registration is None:
                if "scope" in registration:
                    registration["targetPassword"] = secrets.token_urlsafe(32)
                    registration["encryptKey"] = secrets.token_urlsafe(32)
                    registration["relaySecret"] = secrets.token_urlsafe(32)
                self.save_registration(registration)
                self.registration = registration
        info = self.info()
        if "scope" in self.registration:
            # Only the authenticated provisioning client receives the relay secret.
            info["relaySecret"] = self.registration["relaySecret"]
        return self.response(start_response, "200 OK", info)

    def poll(self, environ, start_response):
        if not self.relay_auth(environ):
            return self.response(start_response, "403 Forbidden")
        self.last_poll = time.monotonic()
        try:
            request = self.requests.get(timeout=1.5)
        except queue.Empty:
            return self.response(start_response, "200 OK", {})
        with self.lock:
            if request["id"] not in self.pending:
                return self.response(start_response, "200 OK", {})
        return self.response(start_response, "200 OK", request)

    def complete(self, environ, start_response):
        if not self.relay_auth(environ):
            return self.response(start_response, "403 Forbidden")
        result = json.loads(self.read_body(environ, MAX_MESSAGE))
        with self.lock:
            pending = self.pending.get(result.get("id"))
            if pending is None:
                return self.response(start_response, "404 Not Found")
            if not pending[0].is_set():
                pending[1].append(result)
                pending[0].set()
        return self.response(start_response, "200 OK", {})

    def forward(self, environ, start_response):
        if environ.get("REQUEST_METHOD") == "OPTIONS":
            return self.response(start_response, "200 OK")
        if not self.target_auth(environ):
            return self.response(start_response, "401 Unauthorized", headers=[("WWW-Authenticate", 'Basic realm="Metis"')])
        if environ.get("REQUEST_METHOD") not in METHODS:
            return self.response(start_response, "405 Method Not Allowed")
        if time.monotonic() - self.last_poll > 8:
            return self.response(start_response, "503 Service Unavailable")
        request_id = secrets.token_hex(16)
        request = {"id": request_id, "method": environ["REQUEST_METHOD"], "path": environ["PATH_INFO"],
                   "headers": {key.lower().replace("_", "-"): environ.get("HTTP_" + key, "")
                               for key in ("IF_MATCH", "IF_NONE_MATCH", "DEPTH")},
                   "body": base64.b64encode(self.read_body(environ, MAX_BODY)).decode()}
        event, results = threading.Event(), []
        with self.lock:
            if len(self.pending) >= 8:
                return self.response(start_response, "503 Service Unavailable")
            self.pending[request_id] = (event, results)
        try:
            self.requests.put_nowait(request)
            if not event.wait(timeout=35):
                return self.response(start_response, "503 Service Unavailable")
            result = results[0]
            status = int(result["status"])
            statuses = {200: "OK", 201: "Created", 204: "No Content", 207: "Multi-Status", 400: "Bad Request",
                        403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed", 409: "Conflict",
                        412: "Precondition Failed", 413: "Payload Too Large", 500: "Internal Server Error"}
            headers = [(key, value) for key, value in result.get("headers", {}).items()
                       if key.lower() in {"etag", "content-type", "last-modified", "dav"}
                       and isinstance(value, str) and "\r" not in value and "\n" not in value]
            body = base64.b64decode(result.get("body", ""), validate=True)
            return self.response(start_response, f"{status} {statuses[status]}", headers=headers, body=body)
        except (queue.Full, ValueError, KeyError, TypeError):
            return self.response(start_response, "503 Service Unavailable")
        finally:
            with self.lock:
                self.pending.pop(request_id, None)

    def dispatch(self, environ, start_response):
        path = environ.get("PATH_INFO", "")
        try:
            if path == "/metis-scoped-setup":
                return self.scoped_offer(environ, start_response)
            if path.startswith("/metis-scoped/"):
                return self.scoped_delivery(environ, start_response)
            if path.startswith("/metis-relay/"):
                if path == "/metis-relay/status":
                    if self.basic_auth(environ) or self.target_auth(environ):
                        return self.response(start_response, "200 OK", self.info())
                    return self.response(start_response, "403 Forbidden")
                if environ.get("REQUEST_METHOD") != "POST":
                    return self.response(start_response, "405 Method Not Allowed")
                handler = {"/metis-relay/register": self.register, "/metis-relay/poll": self.poll,
                           "/metis-relay/complete": self.complete}.get(path)
                return handler(environ, start_response) if handler else self.response(start_response, "404 Not Found")
            if path.startswith("/metis-hub/"):
                workspace = path.split("/")[2]
                if not self.registration or workspace != self.registration["workspaceId"]:
                    return self.response(start_response, "404 Not Found")
                # A scope is not operational until the projection and reconciliation
                # engine has an enforceable data boundary. Never fall back to full sync.
                if "scope" in self.registration:
                    if environ.get("REQUEST_METHOD") == "OPTIONS":
                        return self.response(start_response, "200 OK")
                    if not self.target_auth(environ):
                        return self.response(start_response, "401 Unauthorized")
                    return self.response(start_response, "503 Service Unavailable")
                return self.forward(environ, start_response)
            if self.registration and "scope" in self.registration and path != "/metis-pair":
                return self.response(start_response, "403 Forbidden")
        except (ValueError, TypeError, KeyError):
            return self.response(start_response, "400 Bad Request")
        return None

    def scoped_offer(self, environ, start_response):
        if environ.get("REQUEST_METHOD") == "OPTIONS":
            return self.response(start_response, "200 OK")
        method = environ.get("REQUEST_METHOD")
        if method not in ("POST", "DELETE") or not self.basic_auth(environ):
            return self.response(start_response, "403 Forbidden")
        if method == "DELETE":
            with self.lock:
                if self.registration is not None:
                    return self.response(start_response, "409 Conflict")
                self.offer_path.unlink(missing_ok=True)
            return self.response(start_response, "200 OK", {})
        body = json.loads(self.read_body(environ, 256 * 1024))
        if not isinstance(body, dict):
            return self.response(start_response, "400 Bad Request")
        scope = normalize_scope(body.get("scope"))
        projects = body.get("projects")
        if not scope["projectIds"] or scope["pluginIds"] or not isinstance(projects, list):
            return self.response(start_response, "400 Bad Request")
        if any(not isinstance(item, dict) or not isinstance(item.get("id"), str) or not isinstance(item.get("title"), str) or len(item["title"]) > 256 for item in projects):
            return self.response(start_response, "400 Bad Request")
        if sorted(item["id"] for item in projects) != scope["projectIds"]:
            return self.response(start_response, "400 Bad Request")
        offer = {"scope": scope, "projects": [{"id": item["id"], "title": item["title"]} for item in projects]}
        with self.lock:
            if self.registration is not None:
                return self.response(start_response, "409 Conflict")
            temporary = self.offer_path.with_suffix(".tmp")
            with temporary.open("w", encoding="utf-8") as output:
                json.dump(offer, output)
                output.flush()
                os.fsync(output.fileno())
            temporary.replace(self.offer_path)
        return self.response(start_response, "200 OK", {"scopeOffer": offer})

    def scoped_delivery(self, environ, start_response):
        match = re.fullmatch(r"/metis-scoped/([a-f0-9]{32})/([1-9][0-9]{0,15})/(phone-to-pc|pc-to-phone|bootstrap)/(message|ack)", environ.get("PATH_INFO", ""))
        if not match or not self.registration or "scope" not in self.registration:
            return self.response(start_response, "404 Not Found")
        target, revision, direction, resource = match.groups()
        scope = self.registration["scope"]
        if target != scope["targetId"] or int(revision) != scope["revision"]:
            return self.response(start_response, "404 Not Found")
        method = environ.get("REQUEST_METHOD")
        if method == "OPTIONS":
            return self.response(start_response, "200 OK")
        phone_sends = direction == "phone-to-pc" or (direction == "bootstrap" and self.registration["bootstrapSource"] == "phone")
        sender_auth = self.relay_auth if phone_sends else self.target_auth
        receiver_auth = self.target_auth if phone_sends else self.relay_auth
        route = {("PUT", "message"): (sender_auth, "publish"),
                 ("GET", "message"): (receiver_auth, "message"),
                 ("POST", "ack"): (receiver_auth, "acknowledge"),
                 ("GET", "ack"): (sender_auth, "acknowledgement")}.get((method, resource))
        if not route:
            return self.response(start_response, "405 Method Not Allowed")
        authenticate, action = route
        if not authenticate(environ):
            return self.response(start_response, "403 Forbidden")
        mailbox = ScopedMailbox(self.state, target, int(revision), direction)
        try:
            with self.lock:
                handler = getattr(mailbox, action)
                if method == "GET":
                    return self.response(start_response, "200 OK", {"value": handler()})
                payload = json.loads(self.read_body(environ, MAX_MESSAGE))
                if direction == "bootstrap" and (not isinstance(payload, dict) or payload.get("sequence") != 1):
                    raise ValueError("Invalid bootstrap sequence")
                handler(payload)
                return self.response(start_response, "200 OK", {})
        except MailboxConflict:
            return self.response(start_response, "409 Conflict")
