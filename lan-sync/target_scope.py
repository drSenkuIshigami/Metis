"""Validation for a revisioned, independently authorized selective sync target."""

import re


def normalize_scope(value):
    if not isinstance(value, dict):
        raise ValueError("Invalid target scope")
    target_id = value.get("targetId")
    revision = value.get("revision")
    name = value.get("name")
    if not isinstance(target_id, str) or not re.fullmatch(r"[a-f0-9]{32}", target_id):
        raise ValueError("Invalid target identity")
    if type(revision) is not int or not 1 <= revision <= 2**53 - 1:
        raise ValueError("Invalid scope revision")
    if not isinstance(name, str) or not name.strip() or len(name) > 80:
        raise ValueError("Invalid target name")

    def ids(key):
        items = value.get(key)
        if not isinstance(items, list) or len(items) > 1000:
            raise ValueError("Invalid selection")
        if any(not isinstance(item, str) or not 1 <= len(item) <= 128 or
               any(ord(character) < 32 for character in item) for item in items):
            raise ValueError("Invalid selected identity")
        if len(set(items)) != len(items):
            raise ValueError("Duplicate selected identity")
        return sorted(items)

    return {"targetId": target_id, "revision": revision, "name": name.strip(),
            "projectIds": ids("projectIds"), "pluginIds": ids("pluginIds")}
