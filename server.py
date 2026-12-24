#!/usr/bin/env python3
"""
Local HTTPS server for 聊天提词板 (iPad).
Safari on iPadOS requires HTTPS (except localhost) for microphone access.
This script auto-generates a local self-signed certificate and serves the PWA over HTTPS.
"""

import http.server
import os
import socket
import ssl
import subprocess
import getpass
import json
import secrets
import urllib.request
import urllib.error
from urllib.parse import urlsplit
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
CERT_DIR = BASE_DIR / ".certs"
CERT_FILE = CERT_DIR / "cert.pem"
KEY_FILE = CERT_DIR / "key.pem"
PORT = int(os.environ.get("PORT", "8443"))


def get_lan_ip() -> str:
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"


def ensure_self_signed_cert(lan_ip: str) -> None:
    CERT_DIR.mkdir(exist_ok=True)
    if CERT_FILE.exists() and KEY_FILE.exists():
        return
    print("🔐 正在生成本地 HTTPS 证书（供 iPad Safari 获取麦克风权限）...")
    cmd = [
        "openssl",
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-keyout",
        str(KEY_FILE),
        "-out",
        str(CERT_FILE),
        "-days",
        "365",
        "-nodes",
        "-subj",
        f"/CN={lan_ip}",
    ]
    subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(BASE_DIR), **kwargs)

    assets = {"/", "/index.html", "/styles.css", "/manifest.json", "/icon.svg",
              "/app.js", "/audio.js", "/ai.js", "/realtime.js"}

    def send_head(self):
        if urlsplit(self.path).path not in self.assets:
            self.send_error(404)
            return None
        return super().send_head()

    def log_message(self, *args):
        pass

    def reply(self, status, body):
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        if self.path not in ("/api/realtime/client_secrets", "/api/responses"):
            return self.send_error(404)
        if not secrets.compare_digest(self.headers.get("Authorization", "").encode(),
                                      ("Bearer " + self.server.pair).encode()):
            return self.send_error(403)
        try:
            n = int(self.headers.get("Content-Length", 0))
            if not 0 < n <= 32768:
                return self.send_error(413)
            body = json.loads(self.rfile.read(n))
            if self.path.endswith("responses"):
                data = dict(model="gpt-5.4-mini", input=str(body["input"])[:6000],
                            max_output_tokens=min(3000, int(body["max_output_tokens"])),
                            reasoning={"effort": "none"}, store=False)
                if body.get("tools"):
                    data.update(tools=[{"type": "web_search"}], tool_choice="required")
            else:
                config = body["session"]
                trans = config["audio"]["input"]["transcription"]
                if config["type"] != "transcription" or trans["model"] != "gpt-live-transcribe":
                    return self.send_error(400)
                data = {"session": config}
        except (KeyError, TypeError, ValueError):
            return self.send_error(400)
        req = urllib.request.Request("https://api.openai.com/v1/" + self.path[5:],
            data=json.dumps(data).encode(), headers={
                "Authorization": "Bearer " + self.server.api_key,
                "Content-Type": "application/json",
            })
        try:
            with urllib.request.urlopen(req, timeout=55) as res:
                result = json.load(res)
                if "session" in data:
                    result = {"value": result["value"]}
                self.reply(200, json.dumps(result).encode())
        except urllib.error.HTTPError as exc:
            message = {401: "请检查 Mac 上的 OpenAI API Key", 403: "请检查项目的模型访问权限",
                       429: "请检查 API 余额与速率限制"}.get(exc.code, "请检查模型权限和请求设置")
            self.reply(exc.code, json.dumps({"error": {"message": f"OpenAI {exc.code} · {message}"}}).encode())
        except (OSError, ValueError, KeyError):
            self.reply(502, b'{"error":{"message":"OpenAI connection failed"}}')

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()


def main():
    lan_ip = get_lan_ip()
    ensure_self_signed_cert(lan_ip)

    httpd = http.server.ThreadingHTTPServer(("0.0.0.0", PORT), QuietHandler)
    httpd.api_key = os.environ.get("OPENAI_API_KEY") or getpass.getpass("输入 OpenAI API Key（输入时不显示）: ").strip()
    if not httpd.api_key:
        raise SystemExit("未输入 API Key。")
    httpd.pair = secrets.token_hex(6)
    print(f"本次配对码（请勿分享）  {httpd.pair}")
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(certfile=str(CERT_FILE), keyfile=str(KEY_FILE))
    httpd.socket = context.wrap_socket(httpd.socket, server_side=True)

    print("\n========================================================")
    print("🎙️  聊天提词板已启动 (HTTPS)")
    print("========================================================")
    print(f"• 本机 Mac 打开：  https://127.0.0.1:{PORT}")
    print(f"• iPad mini 打开： https://{lan_ip}:{PORT}")
    print("--------------------------------------------------------")
    print("提示：iPad Safari 首次打开本地 HTTPS 会提示“非私密连接”，")
    print("点击「显示详细信息 → 访问此网站」即可正常授权麦克风。")
    print("按 Ctrl+C 停止服务。\n")

    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止服务。")
        httpd.server_close()


if __name__ == "__main__":
    main()
