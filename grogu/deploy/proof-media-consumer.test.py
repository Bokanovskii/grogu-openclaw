import os
from pathlib import Path
import runpy
import tempfile
import unittest


ProofConsumer = runpy.run_path(
    str(Path(__file__).with_name("proof-media-consumer.py"))
)["ProofConsumer"]


class ProofConsumerTest(unittest.TestCase):
    def test_active_consumer_can_outlast_off_host_build(self):
        with tempfile.TemporaryDirectory() as stage:
            path = Path(stage)
            consumer = ProofConsumer(path, 0)
            heartbeat = path / "consumer.heartbeat"
            heartbeat.touch()
            for now in range(1, 7501, 150):
                os.utime(heartbeat, ns=(now, now))
                self.assertTrue(consumer.pending(now))
            (path / "consumer.done").touch()
            self.assertFalse(consumer.pending(7500))

    def test_stale_heartbeat_does_not_keep_media_alive(self):
        with tempfile.TemporaryDirectory() as stage:
            path = Path(stage)
            consumer = ProofConsumer(path, 0)
            (path / "consumer.heartbeat").touch()
            self.assertTrue(consumer.pending(1))
            self.assertTrue(consumer.pending(300))
            with self.assertRaisesRegex(TimeoutError, "stopped renewing"):
                consumer.pending(301)

    def test_non_owned_marker_cannot_release_media(self):
        with tempfile.TemporaryDirectory() as stage:
            path = Path(stage)
            (path / "decoy").touch()
            (path / "consumer.done").symlink_to("decoy")
            with self.assertRaisesRegex(ValueError, "Invalid proof custody marker"):
                ProofConsumer(path, 0).pending(1)


if __name__ == "__main__":
    unittest.main()
