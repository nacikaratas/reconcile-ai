from __future__ import annotations

import argparse
import logging
import os

import uvicorn

from reconcile.composition import build_engine
from reconcile.config import Settings
from reconcile.infrastructure.migrate import migrate
from reconcile.infrastructure.pg_store import PgStore
from reconcile.interface.api import create_app


def serve(port: int) -> None:
    logging.basicConfig(level=logging.INFO)
    settings = Settings()
    migrate(settings.database_url)
    store = PgStore(settings.database_url)
    origins = [o.strip() for o in os.environ.get("CORS_ORIGINS", "http://localhost:3003").split(",")]
    uvicorn.run(create_app(build_engine(settings, store), store, origins), host="0.0.0.0", port=port)


def main() -> None:
    parser = argparse.ArgumentParser(prog="reconcile")
    sub = parser.add_subparsers(dest="command", required=True)
    serve_p = sub.add_parser("serve", help="run the HTTP service")
    serve_p.add_argument("--port", type=int, default=8000)
    sub.add_parser("eval", help="run the synthetic benchmark against a throw-away PostgreSQL (needs Docker)")
    sub.add_parser("explain", help="index benchmark with EXPLAIN ANALYZE on a scratch database")
    sub.add_parser("samples", help="write sample statements and ledger files into ../samples")
    args = parser.parse_args()
    if args.command == "serve":
        serve(args.port)
    elif args.command == "eval":
        from reconcile.simulation.evaluate import main as eval_main

        eval_main()
    elif args.command == "explain":
        from reconcile.simulation.bench import main as bench_main

        bench_main()
    else:
        from reconcile.simulation.samples import main as samples_main

        samples_main()


if __name__ == "__main__":
    main()
