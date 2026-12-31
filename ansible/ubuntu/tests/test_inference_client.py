"""A client must prove generation works before claiming work."""
import json
from pathlib import Path
import runpy
import unittest
from unittest.mock import Mock

check = runpy.run_path(str(Path(__file__).parents[3] / "gateway/check_client.py"))["check"]


class ClientTest(unittest.TestCase):
    def setUp(self):
        self.env = dict(INFERENCE_HOST="gateway.example.org", INFERENCE_MODEL="small",
                        INFERENCE_TOKEN="client-secret")
        self.connect = Mock()
        self.conn = self.connect.return_value
        self.reply = self.conn.getresponse.return_value
        self.reply.status = 200

    def test_missing_secret_or_untrusted_destination(self):
        for changes in [dict(INFERENCE_TOKEN=" "), dict(INFERENCE_HOST="other.example/path")]:
            self.assertTrue(check(self.env | changes, self.connect))
        self.connect.assert_not_called()

    def test_generation(self):
        self.reply.read.return_value = b'{"choices":[{"message":{"content":"42"}}]}'
        self.assertIsNone(check(self.env, self.connect))
        self.connect.assert_called_once_with("gateway.example.org", timeout=60)
        method, path, body, headers = self.conn.request.call_args.args
        self.assertEqual((method, path), ("POST", "/v1/chat/completions"))
        self.assertEqual(json.loads(body)["model"], "small")
        self.assertEqual(headers["Authorization"], "Bearer client-secret")
        self.assertNotIn("client-secret", body)
        self.conn.close.assert_called_once()

    def test_redirect_and_auth_failure_do_not_retry_or_print_responses(self):
        for code in (302, 401, 429):
            self.reply.status = code
            self.assertEqual(check(self.env, self.connect), f"Inference HTTP {code}")
            self.conn.request.assert_called_once()
            self.conn.reset_mock()
        self.reply.read.assert_not_called()

    def test_empty_or_malformed_answer_fails_without_echo(self):
        for body in [b'client-secret', b'{"choices":[{"message":{"content":""}}]}']:
            self.reply.read.return_value = body
            error = check(self.env, self.connect)
            self.assertTrue(error)
            self.assertNotIn("client-secret", error)
