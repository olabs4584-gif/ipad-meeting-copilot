import io
import json
import threading
import unittest
from unittest.mock import patch
import http.client
import http.server
from server import QuietHandler

class Proxy(unittest.TestCase):
    def test_routes(self):
        with http.server.ThreadingHTTPServer(('127.0.0.1', 0), QuietHandler) as srv:
            srv.api_key, srv.pair = 'test-secret', 'pair'
            threading.Thread(target=srv.serve_forever, daemon=True).start()
            self.addCleanup(srv.shutdown)
            def call(path, data=None, auth='pair'):
                conn = http.client.HTTPConnection(*srv.server_address, timeout=3)
                conn.request('GET' if data is None else 'POST', path, json.dumps(data),
                             {'Authorization': 'Bearer ' + auth})
                r = conn.getresponse()
                return r.status, r.read()
            self.assertEqual(call('/')[0], 200)
            self.assertEqual(call('/.certs/key.pem')[0], 404)
            self.assertEqual(call('/api/responses', {}, 'wrong')[0], 403)
            with patch('urllib.request.urlopen') as upstream:
                upstream.return_value = io.BytesIO(b'{"value":"short","session":{}}')
                config = {'type':'transcription','audio':{'input':{'transcription':{'model':'gpt-live-transcribe'}}}}
                self.assertEqual(call('/api/realtime/client_secrets', {'session':config}), (200,b'{"value": "short"}'))
                self.assertEqual(upstream.call_args.args[0].full_url,'https://api.openai.com/v1/realtime/client_secrets')
                upstream.return_value = io.BytesIO(b'{"output":[]}')
                self.assertEqual(call('/api/responses', {'input':'x','max_output_tokens':1600,'tools':[{}]})[0],200)
                req = upstream.call_args.args[0]
                self.assertEqual(req.full_url,'https://api.openai.com/v1/responses')
                self.assertEqual(json.loads(req.data)['tools'],[{'type':'web_search'}])
