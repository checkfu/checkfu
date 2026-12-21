import base64
import hmac
import unittest
from unittest.mock import patch

from checkfu import Checkfu, WebhookVerificationError, verify_webhook

BODY = b'{"type":"event","id":"evt_test","data":{"type":"future.test"}}'
KEY = b"fixture-signing-key"
SECRET = "whsec_" + base64.b64encode(KEY).decode()


def headers(timestamp=1234567890):
    signature = hmac.digest(KEY, f"evt_test.{timestamp}.".encode() + BODY, "sha256")
    return {
        "Webhook-Id": "evt_test",
        "Webhook-Timestamp": str(timestamp),
        "Webhook-Signature": "v1,previous v1," + base64.b64encode(signature).decode(),
    }


@patch("checkfu.time.time", return_value=1234567890)
class Webhooks(unittest.TestCase):
    def test_rotation_and_unknown_event(self, _):
        self.assertEqual(verify_webhook(BODY, headers(), SECRET)["data"]["type"], "future.test")

    def test_rejects_wrong_bytes_and_key(self, _):
        for body, secret in [(BODY + b" ", SECRET), (BODY, "YWJj"), (BODY, "whsec_")]:
            with self.assertRaises(WebhookVerificationError):
                verify_webhook(body, headers(), secret)

    def test_rejects_stale_or_future_delivery(self, _):
        for delta in (-301, 301):
            with self.assertRaises(WebhookVerificationError):
                verify_webhook(BODY, headers(1234567890 + delta), SECRET)


class Client(unittest.TestCase):
    def test_path_values_are_required(self):
        with Checkfu(base_url="http://localhost", api_key="test") as client:
            with self.assertRaises(TypeError):
                client.agents.retrieve()
            with self.assertRaises(ValueError):
                client.sessions.events.list("..")

    def test_refuses_remote_cleartext_credentials(self):
        with self.assertRaises(ValueError):
            Checkfu(base_url="http://example.test", api_key="test")
