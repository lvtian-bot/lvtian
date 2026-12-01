import sys
from contextlib import contextmanager
from pathlib import Path
from threading import Event, Thread

from cheroot.wsgi import Server
from wsgidav.wsgidav_app import WsgiDAVApp


@contextmanager
def test_server(root: Path, port: int):
    app = WsgiDAVApp({
        'provider_mapping': {'/': str(root)},
        'simple_dc': {'user_mapping': {'*': {'testuser': {'password': 'testpassword'}}}},
        'http_authenticator': {'accept_basic': True, 'accept_digest': False, 'default_to_digest': False},
        'dir_browser': {'enable': False},
        'verbose': 1,
    })
    server = Server(('127.0.0.1', port), app)
    server.prepare()
    worker = Thread(target=server.serve, daemon=True)
    worker.start()
    try:
        yield server.socket.getsockname()[1]
    finally:
        server.stop()
        worker.join()


if __name__ == '__main__':
    with test_server(Path(sys.argv[1]), int(sys.argv[2])):
        try:
            Event().wait()
        except KeyboardInterrupt:
            pass
