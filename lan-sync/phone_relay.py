"""Reverse relay for one phone-owned workspace over an authenticated LAN host.

The existing local WebDAV store remains available on its original paths. A
separate workspace path is served only by the paired phone, never by a second
independent copy of the sync files.
"""

import base64
import hashlib
import json
import os
import queue
import re
import secrets
import threading
import time
from pathlib import Path
from target_scope import normalize_scope
from scoped_mailbox import ScopedMailbox, MailboxConflict, cleanup_target_mailboxes


MAX_BODY = 110 * 1024 * 1024
MAX_MESSAGE = 150 * 1024 * 1024
METHODS = {"GET", "HEAD", "PUT", "DELETE", "MKCOL", "PROPFIND"}
POLL_STALE_SECONDS = 20
OFFER_TTL_SECONDS = 900


class PhoneRelay:
    def __init__(self, state: Path, password: str, profile: str):
        self.path = state / "phone-workspace.json"
        self.state = state
        self.offer_path = state / "scoped-offer.json"
        self.phone_offer = None
        self.password = password
        self.profile = profile
        self.targets_path = state / "targets.json"
        self.registration = json.loads(self.path.read_text()) if self.path.exists() else None
        self.targets = json.loads(self.targets_path.read_text(encoding="utf-8")) if self.targets_path.exists() else {}
        if not isinstance(self.targets, dict):
            self.targets = {}
        self.requests = queue.Queue(maxsize=8)
        self.pending = {}
        self.lock = threading.RLock()
        self.last_poll = 0.0
        self.scoped_activity = {}
        self.poll_started = threading.Event()
        self.poll_deadline = 0.0
        self.last_forward_error = None
        # Existing restricted registrations predate independent DAV credentials.
        if self.registration and "scope" in self.registration and "targetPassword" not in self.registration:
            self.registration = {**self.registration, "targetPassword": secrets.token_urlsafe(32),
                                 "encryptKey": secrets.token_urlsafe(32), "relaySecret": secrets.token_urlsafe(32)}
            self.save_registration(self.registration)
        if self.registration and "scope" in self.registration and "bootstrapSource" not in self.registration:
            self.registration["bootstrapSource"] = "phone"
            self.save_registration(self.registration)
        # Migrate any single legacy scoped registration into the multi-target registry.
        if self.registration and "scope" in self.registration:
            tid = self.registration["scope"]["targetId"]
            if tid not in self.targets:
                self.targets[tid] = dict(self.registration)
                self.save_targets()

    def save_registration(self, registration):
        temporary = self.path.with_suffix(".tmp")
        with temporary.open("w", encoding="utf-8") as output:
            json.dump(registration, output)
            output.flush()
            os.fsync(output.fileno())
        temporary.replace(self.path)

    def save_targets(self):
        temporary = self.targets_path.with_suffix(".tmp")
        with temporary.open("w", encoding="utf-8") as output:
            json.dump(self.targets, output)
            output.flush()
            os.fsync(output.fileno())
        temporary.replace(self.targets_path)

    def _target_info(self, record, include_secrets=False, include_relay_secret=False):
        scope = record["scope"]
        info = {
            "hubSupported": True,
            "workspaceId": record["workspaceId"],
            "scope": scope,
            "scopeReady": (
                not record.get("revoked", False)
                and ScopedMailbox(self.state, scope["targetId"], scope["revision"], "bootstrap").acknowledgement() is not None
            ),
            "scopeTransportSupported": True,
            "bootstrapSource": record.get("bootstrapSource", "phone"),
            "revoked": bool(record.get("revoked", False)),
        }
        if "phoneDeviceId" in record:
            info["phoneDeviceId"] = record["phoneDeviceId"]
        if "previousScope" in record and record["previousScope"] is not None:
            info["previousScope"] = record["previousScope"]
        if include_secrets and not record.get("revoked", False):
            seen = self.scoped_activity.get((scope["targetId"], scope["revision"]))
            info["phoneOnline"] = seen is not None and time.monotonic() - seen < 30
            info["password"] = record["targetPassword"]
            info["encryptKey"] = record["encryptKey"]
        if include_relay_secret and not record.get("revoked", False):
            info["relaySecret"] = record["relaySecret"]
        return info

    def _find_target_by_relay_secret(self, environ, include_revoked=False):
        auth = environ.get("HTTP_AUTHORIZATION", "")
        if not auth.startswith("Bearer "):
            return None
        for record in self.targets.values():
            if not include_revoked and record.get("revoked", False):
                continue
            if secrets.compare_digest(auth, "Bearer " + record["relaySecret"]):
                return record
        return None

    def _find_target_by_password(self, environ):
        auth = environ.get("HTTP_AUTHORIZATION", "")
        if not auth.startswith("Basic "):
            return None
        for record in self.targets.values():
            if record.get("revoked", False):
                continue
            expected = "Basic " + base64.b64encode(("metis:" + record["targetPassword"]).encode()).decode()
            if secrets.compare_digest(auth, expected):
                return record
        return None

    def _load_offer(self):
        if not self.offer_path.exists():
            return None
        try:
            offer = json.loads(self.offer_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        if not isinstance(offer, dict) or "scope" not in offer or "projects" not in offer:
            return None
        expires_at = offer.get("offerExpiresAt")
        if expires_at is not None and (not isinstance(expires_at, (int, float)) or time.time() > expires_at):
            return None
        return offer

    @staticmethod
    def _public_offer(offer):
        return {"scope": offer["scope"], "projects": offer["projects"]}

    def has_expired_offer(self):
        with self.lock:
            return self.offer_path.exists() and self._load_offer() is None

    def issue_phone_offer(self):
        # Only an authenticated QR scan can request a new phone-selected target.
        with self.lock:
            if (not self.registration or not self.registration.get("revoked") or
                    self.offer_path.exists() or any(not t.get("revoked") for t in self.targets.values())):
                return None
            self.phone_offer = (secrets.token_urlsafe(32), time.time() + OFFER_TTL_SECONDS)
            return self.phone_offer[0]

    def get_pair_offer(self):
        with self.lock:
            offer = self._load_offer()
            if not offer:
                return None, None
            token = offer.get("offerToken")
            expires_at = offer.get("offerExpiresAt")
            if (
                not isinstance(token, str)
                or not token
                or not isinstance(expires_at, (int, float))
                or time.time() > expires_at
            ):
                return self._public_offer(offer), None
            return self._public_offer(offer), token

    def _basic_password(self, environ):
        auth = environ.get("HTTP_AUTHORIZATION", "")
        if not auth.startswith("Basic "):
            return None
        try:
            decoded = base64.b64decode(auth[6:], validate=True).decode("utf-8")
        except (ValueError, UnicodeDecodeError):
            return None
        if not decoded.startswith("metis:"):
            return None
        return decoded[6:]

    def info(self):
        with self.lock:
            active_targets = [r for r in self.targets.values() if not r.get("revoked", False)]
            offer = self._load_offer()
            if not self.registration:
                info = {
                    "hubSupported": True,
                    "scopeTransportSupported": True,
                    "targetsCount": len(active_targets),
                }
                if offer:
                    info["scopeOffer"] = self._public_offer(offer)
                return info
            if "scope" in self.registration:
                info = self._target_info(self.registration, include_secrets=True)
            else:
                info = {
                    "hubSupported": True,
                    "workspaceId": self.registration["workspaceId"],
                    "encryptKey": self.registration["encryptKey"],
                    "scopeTransportSupported": True,
                }
            if "phoneDeviceId" in self.registration:
                info["phoneDeviceId"] = self.registration["phoneDeviceId"]
            info["targetsCount"] = len(active_targets)
            if offer:
                info["scopeOffer"] = self._public_offer(offer)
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
        is_master = self.basic_auth(environ)
        supplied_token = None if is_master else self._basic_password(environ)
        if not is_master and not supplied_token:
            return self.response(start_response, "403 Forbidden")
        body = json.loads(self.read_body(environ, 8192))
        if not is_master and (not isinstance(body, dict) or "scope" not in body):
            return self.response(start_response, "403 Forbidden")
        if (not isinstance(body, dict) or body.get("profile", "").casefold() != self.profile.casefold() or
                not re.fullmatch(r"[a-f0-9]{32}", body.get("workspaceId", "")) or
                not all(re.fullmatch(r"[A-Za-z0-9_-]{40,128}", body.get(key, ""))
                        for key in ("encryptKey", "relaySecret"))):
            return self.response(start_response, "400 Bad Request")
        registration = {key: body[key] for key in ("workspaceId", "encryptKey", "relaySecret")}
        if "phoneDeviceId" in body:
            if not isinstance(body["phoneDeviceId"], str) or not re.fullmatch(r"[a-f0-9]{32}", body["phoneDeviceId"]):
                return self.response(start_response, "400 Bad Request")
            registration["phoneDeviceId"] = body["phoneDeviceId"]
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
            if "scope" in registration:
                target_id = registration["scope"]["targetId"]
                existing_target = self.targets.get(target_id)
                if existing_target and existing_target.get("revoked", False):
                    return self.response(start_response, "409 Conflict")
                if existing_target is None:
                    # A new scoped target may register alongside existing scoped targets
                    # in the same profile (or alongside an offer matching this targetId).
                    offer = self._load_offer()
                    phone_offer = self.phone_offer
                    if not is_master and not offer:
                        if (not phone_offer or self.offer_path.exists() or
                                time.time() > phone_offer[1] or
                                not secrets.compare_digest(supplied_token, phone_offer[0]) or
                                any(not t.get("revoked") for t in self.targets.values())):
                            return self.response(start_response, "403 Forbidden")
                        registration["offerTokenHash"] = hashlib.sha256(supplied_token.encode("utf-8")).hexdigest()
                        registration["offerTokenExpiresAt"] = phone_offer[1]
                    elif not is_master:
                        if (
                            not offer
                            or not isinstance(offer.get("offerToken"), str)
                            or not secrets.compare_digest(supplied_token, offer["offerToken"])
                            or offer["scope"]["targetId"] != target_id
                        ):
                            return self.response(start_response, "403 Forbidden")
                    if offer:
                        proposed = offer["scope"]
                        scope = registration["scope"]
                        if (registration["bootstrapSource"] != "pc" or scope["targetId"] != proposed["targetId"] or
                                scope["revision"] != proposed["revision"] or not scope["projectIds"] or
                                not set(scope["projectIds"]).issubset(proposed["projectIds"]) or
                                not set(scope["pluginIds"]).issubset(proposed["pluginIds"])):
                            return self.response(start_response, "409 Conflict")
                        if isinstance(offer.get("offerToken"), str) and offer["offerToken"]:
                            registration["offerTokenHash"] = hashlib.sha256(offer["offerToken"].encode("utf-8")).hexdigest()
                            registration["offerTokenExpiresAt"] = offer.get("offerExpiresAt", int(time.time()) + OFFER_TTL_SECONDS)
                    elif registration["bootstrapSource"] != "phone":
                        return self.response(start_response, "409 Conflict")
                    registration["targetPassword"] = secrets.token_urlsafe(32)
                    registration["encryptKey"] = secrets.token_urlsafe(32)
                    registration["relaySecret"] = secrets.token_urlsafe(32)
                    registration["revoked"] = False
                    self.scoped_activity[target_id, scope["revision"]] = time.monotonic()
                    self.targets[target_id] = registration
                    self.save_targets()
                    if offer and offer["scope"]["targetId"] == target_id:
                        self.offer_path.unlink(missing_ok=True)
                    self.phone_offer = None
                    if self.registration is None or self.registration.get("revoked"):
                        self.save_registration(registration)
                        self.registration = registration
                else:
                    if not is_master:
                        stored_hash = existing_target.get("offerTokenHash")
                        expires_at = existing_target.get("offerTokenExpiresAt")
                        supplied_hash = hashlib.sha256(supplied_token.encode("utf-8")).hexdigest()
                        if (
                            not isinstance(stored_hash, str)
                            or not isinstance(expires_at, (int, float))
                            or time.time() > expires_at
                            or not secrets.compare_digest(supplied_hash, stored_hash)
                        ):
                            return self.response(start_response, "403 Forbidden")
                    # Idempotent retry for the same targetId must match credentials/scope.
                    comparable = {
                        k: v for k, v in existing_target.items()
                        if k not in ("targetPassword", "previousScope", "revoked", "offerTokenHash", "offerTokenExpiresAt")
                    }
                    registration["encryptKey"] = existing_target["encryptKey"]
                    registration["relaySecret"] = existing_target["relaySecret"]
                    if "phoneDeviceId" not in comparable:
                        registration.pop("phoneDeviceId", None)
                    if comparable != registration:
                        return self.response(start_response, "409 Conflict")
                return self.response(
                    start_response,
                    "200 OK",
                    self._target_info(self.targets[target_id], include_secrets=True, include_relay_secret=True),
                )
            # Full-profile workspace registration (unchanged single-workspace path)
            if self.registration is None and self.offer_path.exists():
                return self.response(start_response, "409 Conflict")
            existing = None if self.registration is None else {
                key: value for key, value in self.registration.items() if key != "targetPassword"
            }
            if existing is not None and "phoneDeviceId" not in existing:
                registration.pop("phoneDeviceId", None)
            if existing is not None and existing != registration:
                return self.response(start_response, "409 Conflict")
            if self.registration is None:
                self.save_registration(registration)
                self.registration = registration
            # Registration completes before Android starts its polling coroutine.
            if self.poll_is_stale(time.monotonic()):
                self.poll_started.clear()
                self.poll_deadline = time.monotonic() + 3
        return self.response(start_response, "200 OK", self.info())

    def revise(self, environ, start_response):
        is_master = self.basic_auth(environ)
        bearer_target = None if is_master else self._find_target_by_relay_secret(environ)
        if not is_master and not bearer_target:
            return self.response(start_response, "403 Forbidden")
        body = json.loads(self.read_body(environ, 8192))
        if not isinstance(body, dict):
            return self.response(start_response, "400 Bad Request")
        next_scope = normalize_scope(body.get("scope"))
        if not next_scope["projectIds"]:
            return self.response(start_response, "400 Bad Request")
        with self.lock:
            target_id = next_scope["targetId"]
            # A paired target's Bearer token may only revise its own scope, never another target.
            if bearer_target and bearer_target["scope"]["targetId"] != target_id:
                return self.response(start_response, "403 Forbidden")
            record = self.targets.get(target_id)
            if not record or record.get("revoked", False):
                return self.response(start_response, "409 Conflict")
            current = record["scope"]
            if next_scope == current:
                return self.response(start_response, "200 OK", self._target_info(record, include_secrets=is_master))
            if next_scope["revision"] != current["revision"] + 1:
                return self.response(start_response, "409 Conflict")
            for direction in ("bootstrap", "pc-to-phone", "phone-to-pc"):
                if ScopedMailbox(self.state, current["targetId"], current["revision"], direction).message() is not None:
                    return self.response(start_response, "409 Conflict")
            updated = {**record, "previousScope": current, "scope": next_scope}
            self.targets[target_id] = updated
            self.save_targets()
            if self.registration and "scope" in self.registration and self.registration["scope"]["targetId"] == target_id:
                self.save_registration(updated)
                self.registration = updated
            cleanup_target_mailboxes(self.state, target_id, keep_revision=next_scope["revision"])
            return self.response(start_response, "200 OK", self._target_info(updated, include_secrets=is_master))

    def list_targets(self, environ, start_response):
        if not self.basic_auth(environ):
            return self.response(start_response, "403 Forbidden")
        with self.lock:
            items = [
                self._target_info(record, include_secrets=True)
                for record in sorted(self.targets.values(), key=lambda r: r["scope"]["name"].casefold())
            ]
        return self.response(start_response, "200 OK", {"targets": items})

    def revoke_target(self, environ, start_response):
        if not self.basic_auth(environ):
            return self.response(start_response, "403 Forbidden")
        body = json.loads(self.read_body(environ, 4096))
        target_id = body.get("targetId") if isinstance(body, dict) else None
        if not isinstance(target_id, str) or not re.fullmatch(r"[a-f0-9]{32}", target_id):
            return self.response(start_response, "400 Bad Request")
        with self.lock:
            record = self.targets.get(target_id)
            if not record:
                return self.response(start_response, "404 Not Found")
            updated = {**record, "revoked": True}
            self.targets[target_id] = updated
            self.save_targets()
            if self.registration and "scope" in self.registration and self.registration["scope"]["targetId"] == target_id:
                self.save_registration(updated)
                self.registration = updated
            cleanup_target_mailboxes(self.state, target_id)
            return self.response(start_response, "200 OK", self._target_info(updated))

    def detach_workspace(self, environ, start_response):
        if not self.basic_auth(environ):
            return self.response(start_response, "403 Forbidden")
        with self.lock:
            if self.registration is not None and "scope" not in self.registration:
                if self.path.exists():
                    backup = self.state / f"phone-workspace.backup-{int(time.time())}.json"
                    self.path.replace(backup)
                self.registration = None
        return self.response(start_response, "200 OK", self.info())

    def poll(self, environ, start_response):
        if not self.relay_auth(environ):
            return self.response(start_response, "403 Forbidden")
        self.last_poll = time.monotonic()
        self.poll_deadline = 0.0
        self.poll_started.set()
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

    def poll_is_stale(self, now):
        return not self.last_poll or now - self.last_poll > POLL_STALE_SECONDS

    def relay_status(self):
        now = time.monotonic()
        if self.poll_is_stale(now):
            return "starting" if now < self.poll_deadline else "offline"
        if self.last_forward_error and self.last_forward_error[1] != "offline" and now - self.last_forward_error[0] < 30:
            return self.last_forward_error[1]
        return "ready"

    def unavailable(self, start_response, reason):
        self.last_forward_error = (time.monotonic(), reason)
        return self.response(start_response, "503 Service Unavailable", {"reason": reason})

    def forward(self, environ, start_response):
        if environ.get("REQUEST_METHOD") == "OPTIONS":
            return self.response(start_response, "200 OK")
        if not self.target_auth(environ):
            return self.response(start_response, "401 Unauthorized", headers=[("WWW-Authenticate", 'Basic realm="Metis"')])
        if environ.get("REQUEST_METHOD") not in METHODS:
            return self.response(start_response, "405 Method Not Allowed")
        now = time.monotonic()
        if self.poll_is_stale(now) and now < self.poll_deadline:
            self.poll_started.wait(self.poll_deadline - now)
        if self.poll_is_stale(time.monotonic()):
            return self.unavailable(start_response, "offline")
        request_id = secrets.token_hex(16)
        request = {"id": request_id, "method": environ["REQUEST_METHOD"], "path": environ["PATH_INFO"],
                   "headers": {key.lower().replace("_", "-"): environ.get("HTTP_" + key, "")
                               for key in ("IF_MATCH", "IF_NONE_MATCH", "DEPTH")},
                   "body": base64.b64encode(self.read_body(environ, MAX_BODY)).decode()}
        event, results = threading.Event(), []
        with self.lock:
            if len(self.pending) >= 8:
                return self.unavailable(start_response, "busy")
            self.pending[request_id] = (event, results)
        try:
            self.requests.put_nowait(request)
            if not event.wait(timeout=35):
                return self.unavailable(start_response, "timeout")
            result = results[0]
            status = int(result["status"])
            statuses = {200: "OK", 201: "Created", 204: "No Content", 207: "Multi-Status", 400: "Bad Request",
                        403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed", 409: "Conflict",
                        412: "Precondition Failed", 413: "Payload Too Large", 500: "Internal Server Error"}
            headers = [(key, value) for key, value in result.get("headers", {}).items()
                       if key.lower() in {"etag", "content-type", "last-modified", "dav"}
                       and isinstance(value, str) and "\r" not in value and "\n" not in value]
            body = base64.b64decode(result.get("body", ""), validate=True)
            self.last_forward_error = None
            return self.response(start_response, f"{status} {statuses[status]}", headers=headers, body=body)
        except queue.Full:
            return self.unavailable(start_response, "busy")
        except (ValueError, KeyError, TypeError):
            return self.unavailable(start_response, "invalid-response")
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
                    if self.basic_auth(environ):
                        info = self.info()
                        if self.registration and "scope" not in self.registration:
                            info["phoneRelayStatus"] = self.relay_status()
                            info["lastPhonePollAgeSeconds"] = int(time.monotonic() - self.last_poll) if self.last_poll else None
                        return self.response(start_response, "200 OK", info)
                    target_by_pw = self._find_target_by_password(environ)
                    if target_by_pw:
                        return self.response(start_response, "200 OK", self._target_info(target_by_pw, include_secrets=True))
                    if self.target_auth(environ):
                        return self.response(start_response, "200 OK", self.info())
                    target_by_bearer = self._find_target_by_relay_secret(environ, include_revoked=True)
                    if target_by_bearer:
                        if target_by_bearer.get("revoked", False):
                            return self.response(start_response, "403 Forbidden", {"revoked": True})
                        scope = target_by_bearer["scope"]
                        with self.lock:
                            self.scoped_activity[scope["targetId"], scope["revision"]] = time.monotonic()
                        return self.response(start_response, "200 OK", self._target_info(target_by_bearer))
                    return self.response(start_response, "403 Forbidden")
                if environ.get("REQUEST_METHOD") != "POST":
                    return self.response(start_response, "405 Method Not Allowed")
                handler = {
                    "/metis-relay/register": self.register,
                    "/metis-relay/poll": self.poll,
                    "/metis-relay/complete": self.complete,
                    "/metis-relay/revise": self.revise,
                    "/metis-relay/targets": self.list_targets,
                    "/metis-relay/targets/revoke": self.revoke_target,
                    "/metis-relay/detach-workspace": self.detach_workspace,
                }.get(path)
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
                if self.registration is not None and "scope" not in self.registration:
                    return self.response(start_response, "409 Conflict")
                self.offer_path.unlink(missing_ok=True)
            return self.response(start_response, "200 OK", {})
        body = json.loads(self.read_body(environ, 256 * 1024))
        if not isinstance(body, dict):
            return self.response(start_response, "400 Bad Request")
        scope = normalize_scope(body.get("scope"))
        projects = body.get("projects")
        if not scope["projectIds"] or not isinstance(projects, list):
            return self.response(start_response, "400 Bad Request")
        if any(not isinstance(item, dict) or not isinstance(item.get("id"), str) or not isinstance(item.get("title"), str) or len(item["title"]) > 256 for item in projects):
            return self.response(start_response, "400 Bad Request")
        if sorted(item["id"] for item in projects) != scope["projectIds"]:
            return self.response(start_response, "400 Bad Request")
        public_offer = {"scope": scope, "projects": [{"id": item["id"], "title": item["title"]} for item in projects]}
        stored_offer = {
            **public_offer,
            "offerToken": secrets.token_urlsafe(32),
            "offerExpiresAt": int(time.time()) + OFFER_TTL_SECONDS,
        }
        with self.lock:
            if self.registration is not None and "scope" not in self.registration:
                return self.response(start_response, "409 Conflict")
            if scope["targetId"] in self.targets:
                return self.response(start_response, "409 Conflict")
            self.phone_offer = None
            temporary = self.offer_path.with_suffix(".tmp")
            with temporary.open("w", encoding="utf-8") as output:
                json.dump(stored_offer, output)
                output.flush()
                os.fsync(output.fileno())
            temporary.replace(self.offer_path)
        return self.response(start_response, "200 OK", {"scopeOffer": public_offer})

    def scoped_delivery(self, environ, start_response):
        match = re.fullmatch(r"/metis-scoped/([a-f0-9]{32})/([1-9][0-9]{0,15})/(phone-to-pc|pc-to-phone|bootstrap)/(message|ack)", environ.get("PATH_INFO", ""))
        if not match:
            return self.response(start_response, "404 Not Found")
        target, revision, direction, resource = match.groups()
        with self.lock:
            record = self.targets.get(target)
        if not record or record.get("revoked", False) or "scope" not in record:
            return self.response(start_response, "404 Not Found")
        scope = record["scope"]
        if int(revision) != scope["revision"]:
            return self.response(start_response, "404 Not Found")
        method = environ.get("REQUEST_METHOD")
        if method == "OPTIONS":
            return self.response(start_response, "200 OK")
        phone_sends = direction == "phone-to-pc" or (direction == "bootstrap" and record.get("bootstrapSource", "phone") == "phone")
        def _target_pw_ok(env):
            expected = "Basic " + base64.b64encode(("metis:" + record["targetPassword"]).encode()).decode()
            return secrets.compare_digest(env.get("HTTP_AUTHORIZATION", ""), expected)
        def _target_relay_ok(env):
            return secrets.compare_digest(env.get("HTTP_AUTHORIZATION", ""), "Bearer " + record["relaySecret"])
        sender_auth = _target_relay_ok if phone_sends else _target_pw_ok
        receiver_auth = _target_pw_ok if phone_sends else _target_relay_ok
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
                if authenticate is _target_relay_ok:
                    self.scoped_activity[target, int(revision)] = time.monotonic()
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
