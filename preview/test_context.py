"""Keep the preview Docker context aligned with its literal COPY contract."""
from pathlib import Path
import shlex
import unittest

ROOT = Path(__file__).resolve().parents[1]
DOCKERFILE = ROOT / "preview/Dockerfile"
IGNORE = DOCKERFILE.with_name("Dockerfile.dockerignore")

EXPECTED = {
    "packages/pi-tools/package.json",
    "packages/pi-tools",
    "preview/smoke.sh",
}
REOPEN = [
    "!packages",
    "!packages/pi-tools",
    "!packages/pi-tools/**",
    "!preview",
    "!preview/smoke.sh",
]
DENY = [
    "**/.git", "**/node_modules", "**/.env", "**/.env.*", "**/*.env",
    "**/.npmrc", "**/*.pem", "**/*.key", "**/*.log", "**/dist",
    "**/coverage", "**/target", "**/__pycache__",
]


def check_context(dockerfile, ignore):
    sources = set()
    for line in dockerfile.splitlines():
        instruction = line.strip()
        if not instruction or instruction.startswith("#"):
            continue
        parts = shlex.split(instruction)
        if parts[0].upper() == "ADD":
            raise ValueError("ADD needs context review")
        if parts[0].upper() != "COPY":
            continue
        if parts[1].startswith("--from="):
            continue
        if len(parts) < 3 or any(part.startswith("--") for part in parts[1:]):
            raise ValueError(f"unreviewed COPY: {line}")
        sources.update(part.rstrip("/") for part in parts[1:-1])
    if sources != EXPECTED:
        raise ValueError(f"unexpected local COPY sources: {sources}")
    patterns = [line.strip() for line in ignore.splitlines()
                if line.strip() and not line.startswith("#")]
    if not patterns or patterns[0] != "**":
        raise ValueError("context must deny by default")
    if [p for p in patterns if p.startswith("!")] != REOPEN:
        raise ValueError("unexpected context re-open rules")
    if not patterns.index("!packages") < patterns.index("packages/**") < patterns.index("!packages/pi-tools"):
        raise ValueError("packages allowlist order changed")
    if not patterns.index("!preview") < patterns.index("preview/**") < patterns.index("!preview/smoke.sh"):
        raise ValueError("preview allowlist order changed")
    for item in DENY:
        if item not in patterns or patterns.index(item) <= patterns.index("!preview/smoke.sh"):
            raise ValueError(f"missing late exclusion: {item}")


class PreviewContextTests(unittest.TestCase):
    def setUp(self):
        self.dockerfile = DOCKERFILE.read_text()
        self.ignore = IGNORE.read_text()

    def test_exact_context(self):
        check_context(self.dockerfile, self.ignore)

    def test_new_copy_and_add_require_review(self):
        for line in ("COPY other/ /other/", "ADD other.tar /other/"):
            with self.subTest(line=line), self.assertRaises(ValueError):
                check_context(self.dockerfile + "\n" + line, self.ignore)

    def test_lost_and_reopened_secret_exclusions_fail(self):
        for bad in (self.ignore.replace("**/.env\n", ""), self.ignore + "\n!packages/pi-tools/.env\n"):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                check_context(self.dockerfile, bad)


if __name__ == "__main__":
    unittest.main()
