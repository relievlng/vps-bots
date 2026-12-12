"""
db_mysql.py — drop-in replacement for sqlite3 when using MariaDB/MySQL.

Usage in void_bot.py:
    Replace:  import sqlite3
    With:     from db_mysql import Connection, connect
    Replace:  sqlite3.connect(DB_PATH)   with   connect()
    Replace:  sqlite3.Row               with   dict  (rows already come back as dicts)

Env vars (same as server/.env):
    DB_HOST, DB_PORT, DB_NAME, DB_USER, DB_PASS
"""

import os
import pymysql
import pymysql.cursors
import threading

_lock = threading.Lock()
_pool = []

_HOST = os.environ.get("DB_HOST", "127.0.0.1")
_PORT = int(os.environ.get("DB_PORT", 3306))
_NAME = os.environ.get("DB_NAME", "voiddb")
_USER = os.environ.get("DB_USER", "voiduser")
_PASS = os.environ.get("DB_PASS", "")


def _new_conn():
    return pymysql.connect(
        host=_HOST,
        port=_PORT,
        db=_NAME,
        user=_USER,
        password=_PASS,
        charset="utf8mb4",
        cursorclass=pymysql.cursors.DictCursor,
        autocommit=False,
    )


class Cursor:
    """Thin sqlite3-compatible cursor over pymysql."""

    def __init__(self, cur):
        self._cur = cur
        self.lastrowid = None
        self.rowcount = 0

    # sqlite3 uses ? as placeholder; MySQL uses %s
    @staticmethod
    def _fix(sql):
        return sql.replace("?", "%s")

    def execute(self, sql, params=()):
        self._cur.execute(self._fix(sql), params)
        self.lastrowid = self._cur.lastrowid
        self.rowcount = self._cur.rowcount

    def executemany(self, sql, seq):
        self._cur.executemany(self._fix(sql), seq)
        self.rowcount = self._cur.rowcount

    def fetchone(self):
        row = self._cur.fetchone()
        return _Row(row) if row else None

    def fetchall(self):
        return [_Row(r) for r in self._cur.fetchall()]

    def __iter__(self):
        for row in self._cur:
            yield _Row(row)

    def close(self):
        self._cur.close()


class _Row(dict):
    """Dict subclass that also allows column access by index (sqlite3.Row compat)."""

    def __getitem__(self, key):
        if isinstance(key, int):
            return list(self.values())[key]
        return super().__getitem__(key)


class Connection:
    def __init__(self, conn):
        self._conn = conn

    def cursor(self):
        return Cursor(self._conn.cursor())

    def execute(self, sql, params=()):
        cur = self.cursor()
        cur.execute(sql, params)
        return cur

    def executemany(self, sql, seq):
        cur = self.cursor()
        cur.executemany(sql, seq)
        return cur

    def commit(self):
        self._conn.commit()

    def rollback(self):
        self._conn.rollback()

    def close(self):
        self._conn.close()

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        if exc_type:
            self.rollback()
        else:
            self.commit()
        self.close()


def connect():
    """Return a new Connection — mirrors sqlite3.connect() signature."""
    return Connection(_new_conn())
