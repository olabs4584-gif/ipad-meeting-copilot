#!/usr/bin/env python3
"""
Local HTTPS server for iPad mini Meeting Copilot.
Safari on iPadOS requires HTTPS (except localhost) for microphone access.
This script auto-generates a local self-signed certificate and serves the PWA over HTTPS.
"""

import http.server
import os
import socket
import ssl
import subprocess
import sys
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

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()


def main():
    lan_ip = get_lan_ip()
    ensure_self_signed_cert(lan_ip)

    httpd = http.server.ThreadingHTTPServer(("0.0.0.0", PORT), QuietHandler)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(certfile=str(CERT_FILE), keyfile=str(KEY_FILE))
    httpd.socket = context.wrap_socket(httpd.socket, server_side=True)

    print("\n========================================================")
    print("🎙️  iPad mini 会议实时提词助手已启动 (HTTPS)")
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
