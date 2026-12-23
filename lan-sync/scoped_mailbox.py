"""Durable, revision-bound storage for encrypted selective-sync deliveries."""

import base64
import hashlib
import json
import os
import re


class MailboxConflict(ValueError):
    pass


class ScopedMailbox:
    def __init__(self, state, target_id, revision, direction):
        self.target_id = target_id
        self.revision = revision
        self.path = state / "scoped-mailboxes" / target_id / str(revision) / (direction + ".json")

    def _load(self):
        if not self.path.exists():
            return {"acknowledgement": None, "pending": None}
        return json.loads(self.path.read_text(encoding="utf-8"))

    def _save(self, value):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        temporary = self.path.with_suffix(".tmp")
        with temporary.open("w", encoding="utf-8") as output:
            json.dump(value, output, separators=(",", ":"))
            output.flush()
            os.fsync(output.fileno())
        temporary.replace(self.path)

    def _identity(self, value):
        if (not isinstance(value, dict) or value.get("targetId") != self.target_id or
                type(value.get("revision")) is not int or value["revision"] != self.revision or
                type(value.get("sequence")) is not int or not 1 <= value["sequence"] <= 2**53 - 1 or
                not isinstance(value.get("messageId"), str) or not re.fullmatch(r"[a-f0-9]{64}", value["messageId"])):
            raise ValueError("Invalid delivery identity")
        return {key: value[key] for key in ("targetId", "revision", "sequence", "messageId")}

    def message(self):
        return self._load()["pending"]

    def acknowledgement(self):
        return self._load()["acknowledgement"]

    def publish(self, value):
        identity = self._identity(value)
        ciphertext = value.get("ciphertext")
        if (not isinstance(ciphertext, str) or not ciphertext or
                hashlib.sha256(ciphertext.encode("utf-8")).hexdigest() != identity["messageId"]):
            raise ValueError("Invalid encrypted delivery")
        if len(base64.b64decode(ciphertext, validate=True)) < 44:
            raise ValueError("Invalid encrypted delivery")
        message = {**identity, "ciphertext": ciphertext}
        state = self._load()
        acknowledged = state["acknowledgement"]
        if acknowledged == identity:
            return
        if state["pending"] == message:
            return
        if state["pending"] or identity["sequence"] != (acknowledged["sequence"] if acknowledged else 0) + 1:
            raise MailboxConflict("Delivery is pending or out of sequence")
        state["pending"] = message
        self._save(state)

    def acknowledge(self, value):
        identity = self._identity(value)
        state = self._load()
        if state["acknowledgement"] == identity:
            return
        if not state["pending"] or self._identity(state["pending"]) != identity:
            raise MailboxConflict("Acknowledgement does not match pending delivery")
        state["acknowledgement"] = identity
        state["pending"] = None
        self._save(state)
