"""Bounded, credential-free public media reads for untrusted result URLs.

This intentionally does not use the general API proxy: that proxy permits user
configured private model servers. Pin the validated address at each hop. For
HTTPS video only, a confirmed TUN DNS mapping may stand in for the public IP.
"""
import concurrent.futures
import http.client
import ipaddress
import re
import socket
import ssl
import time
import uuid
from urllib.parse import urlsplit

from backend import state

_dns_pool = concurrent.futures.ThreadPoolExecutor(max_workers=4, thread_name_prefix='public-media-dns')
_FAKE_IP_RANGE = ipaddress.ip_network('198.18.0.0/15')


class MediaAddressBlocked(ValueError):
    pass


class MediaDnsError(ValueError):
    pass


def _addresses(hostname, port, deadline):
    future = _dns_pool.submit(socket.getaddrinfo, hostname, port, 0, socket.SOCK_STREAM)
    try:
        addresses = future.result(timeout=max(0, deadline - time.monotonic()))
    except Exception as error:
        future.cancel()
        raise MediaDnsError('媒体地址解析失败或超时') from error
    return [ipaddress.ip_address(item[4][0]) for item in addresses]


def _synthetic_video_dns(parsed, addresses, deadline):
    # A TUN resolver maps even unresolvable names to distinct synthetic IPs.
    # Never infer this from the destination's own DNS records alone.
    if (parsed.scheme != 'https' or parsed.port not in (None, 443)
            or not re.fullmatch(r'(?:[a-z0-9-]+\.)+[a-z]{2,63}', parsed.hostname)
            or parsed.hostname.endswith(('.localhost', '.local', '.internal', '.lan', '.invalid', '.home', '.arpa'))
            or not addresses or not all(ip in _FAKE_IP_RANGE for ip in addresses)):
        return False
    try:
        probe = _addresses(uuid.uuid4().hex + '.invalid.', 443, deadline)
    except MediaDnsError:
        return False
    return bool(probe) and all(ip in _FAKE_IP_RANGE and ip not in addresses for ip in probe)


def resolve_public_url(url, timeout=5, *, video_result=False):
    if not isinstance(url, str) or len(url) > 8192 or any(ord(char) < 33 for char in url):
        raise ValueError('媒体地址无效')
    parsed = urlsplit(url)
    if parsed.scheme not in ('http', 'https') or not parsed.hostname or parsed.username is not None or parsed.password is not None:
        raise ValueError('仅支持无凭据的公共 HTTP(S) 媒体地址')
    port = parsed.port or (443 if parsed.scheme == 'https' else 80)
    deadline = time.monotonic() + timeout
    addresses = _addresses(parsed.hostname, port, deadline)
    if not addresses or any(not ip.is_global or ip.is_multicast or ip.is_reserved for ip in addresses):
        if not video_result or not _synthetic_video_dns(parsed, addresses, deadline):
            raise MediaAddressBlocked('不允许读取本机、私有网络或保留地址')
    return parsed, port, str(addresses[0])


class _TlsConnection(http.client.HTTPConnection):
    def __init__(self, *args, target_hostname, deadline, **kwargs):
        super().__init__(*args, **kwargs)
        self.target_hostname = target_hostname
        self.deadline = deadline

    def connect(self):
        super().connect()
        remaining = self.deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError('媒体读取超时')
        self.sock.settimeout(remaining)
        self.sock = ssl.create_default_context().wrap_socket(self.sock, server_hostname=self.target_hostname)


def open_public_media(url, timeout, *, accept, agent, video_result=False):
    deadline = time.monotonic() + timeout
    parsed, port, ip = resolve_public_url(url, timeout=min(5, timeout), video_result=video_result)
    timeout = deadline - time.monotonic()
    if timeout <= 0:
        raise TimeoutError('媒体读取超时')
    proxy = state.ACTIVE_PROXY or {}
    host = str(proxy.get('ip') or '127.0.0.1') if proxy.get('enabled') else parsed.hostname
    connect_port = int(proxy.get('port') or 7890) if proxy.get('enabled') else port
    cls = _TlsConnection if parsed.scheme == 'https' else http.client.HTTPConnection
    kwargs = {'target_hostname': parsed.hostname, 'deadline': deadline} if cls is _TlsConnection else {}
    connection = cls(host, connect_port, timeout=timeout, **kwargs)
    if proxy.get('enabled'):
        connection.set_tunnel(ip, port)
    else:
        # Keep original Host/SNI, but never resolve that hostname again on connect.
        connection._create_connection = lambda address, timeout, source_address=None: socket.create_connection((ip, port), timeout, source_address)
    path = parsed.path or '/'
    if parsed.query:
        path += '?' + parsed.query
    try:
        connection.request('GET', path, headers={'Host': parsed.netloc, 'Accept': accept, 'User-Agent': agent, 'Connection': 'close'})
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError('媒体读取超时')
        if connection.sock:
            connection.sock.settimeout(remaining)
        return connection, connection.getresponse()
    except Exception:
        connection.close()
        raise
