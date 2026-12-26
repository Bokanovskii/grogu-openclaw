import hashlib
import json
from pathlib import Path
import subprocess
import tarfile
import tempfile
import unittest


PACKAGER = Path(__file__).with_name("package-protected-backend.sh")


class PrepareProtectedBackendTest(unittest.TestCase):
    def setUp(self):
        state = tempfile.TemporaryDirectory()
        self.addCleanup(state.cleanup)
        self.checkout = Path(state.name) / "checkout"
        self.checkout.mkdir()
        self.artifact = Path(state.name) / "artifact"
        (self.artifact / "entry").mkdir(parents=True)
        self.git("init", "--quiet")
        (self.checkout / "tracked input.txt").write_text("source")
        (self.checkout / "symlink").symlink_to("untracked")
        self.git("add", "tracked input.txt", "symlink")
        self.git("-c", "user.name=Proof", "-c", "user.email=proof@example.invalid",
                 "commit", "--quiet", "-m", "fixture")
        self.revision = self.git("rev-parse", "HEAD").strip()
        for path in (
            "dist/grogu-maint.js", "dist/protected-runtime-source/manifest.json",
            "dist/protected-runtime-source/source.bin", "dist/protected-startup-plugins/manifest.json",
            "dist/addon/node_modules/private.txt", "packages/gateway-protocol/dist/index.mjs",
            "grogu/plugins/example/dist/index.mjs", "untracked",
        ):
            target = self.checkout / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(path)
        self.stamp = self.checkout / "dist/build-info.json"
        self.stamp.write_text(json.dumps({"commit": self.revision}))
        for name, body in (("entry", "export const entry = 1;\n"),
                           ("release", "export const release = 2;\n")):
            (self.artifact / "entry" / f"{name}.mjs").write_text(
                f"// grogu-entry-source: {self.revision}\n{body}")
        self.transport = self.artifact / f"backend-{self.revision}.tgz"

    def git(self, *args):
        return subprocess.check_output(
            ["git", "-c", "core.hooksPath=/dev/null", *args], cwd=self.checkout, text=True)

    def package(self):
        return subprocess.run(
            ["bash", str(PACKAGER.resolve()), self.revision, str(self.artifact)],
            cwd=self.checkout, capture_output=True, text=True)

    def test_exact_source_and_runtime_artifacts_exclude_private_inputs(self):
        result = self.package()
        self.assertEqual(result.returncode, 0, result.stderr)
        with tarfile.open(self.transport, "r:gz") as archive:
            names = archive.getnames()
            self.assertIn("tracked input.txt", names)
            self.assertIn("packages/gateway-protocol/dist/index.mjs", names)
            self.assertIn("grogu/plugins/example/dist/index.mjs", names)
            self.assertIn("dist/protected-runtime-source/source.bin", names)
            self.assertNotIn("symlink", names)
            self.assertNotIn("untracked", names)
            self.assertFalse(any("node_modules" in name.split("/") for name in names))
            self.assertEqual(json.load(archive.extractfile("grogu-release.json")), {
                "kind": "backend",
                "sourceCommit": self.revision,
                "entry": {
                    "entrySha256": hashlib.sha256(b"export const entry = 1;\n").hexdigest(),
                    "releaseSha256": hashlib.sha256(b"export const release = 2;\n").hexdigest(),
                },
            })
        self.assertFalse(list(self.artifact.glob("backend-manifest.*")))

    def test_stale_build_outputs_do_not_publish_an_archive(self):
        self.stamp.write_text(json.dumps({"commit": "f" * 40}))
        result = self.package()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("do not match the reviewed source commit", result.stderr)
        self.assertFalse(self.transport.exists())


if __name__ == "__main__":
    unittest.main()
