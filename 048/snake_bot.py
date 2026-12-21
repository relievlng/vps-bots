"""
Snake screen bot (Windows, Python 3, no extra packages needed).

It watches the game board on your screen, finds the snake and the red square,
and presses W / A / S / D to steer.

Strategy: the bot follows a loop that visits every square of the board
(a "Hamiltonian cycle"), so the snake can never trap itself, and it takes
safe shortcuts toward the red square while there is room. This is how it can
fill the whole board.

Usage:
    py snake_bot.py                 play (you get 5 seconds to click the game)
    py snake_bot.py --test pic.png  check board detection on a screenshot
    py snake_bot.py --simulate 20   play 20 games in a simulator (no screen)

Press ESC at any time to stop the bot.
"""

import argparse
import ctypes
import random
import sys
import time
from collections import deque
from ctypes import wintypes

# --------------------------------------------------------------------------
# Windows plumbing: DPI, screen capture, key presses
# --------------------------------------------------------------------------

IS_WINDOWS = sys.platform == "win32"

if IS_WINDOWS:
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    gdi32 = ctypes.WinDLL("gdi32", use_last_error=True)

    # Use real pixels even when Windows display scaling is on.
    try:
        ctypes.WinDLL("shcore").SetProcessDpiAwareness(2)
    except Exception:
        try:
            user32.SetProcessDPIAware()
        except Exception:
            pass

    user32.GetDC.argtypes = [wintypes.HWND]
    user32.GetDC.restype = wintypes.HDC
    user32.ReleaseDC.argtypes = [wintypes.HWND, wintypes.HDC]
    user32.GetSystemMetrics.argtypes = [ctypes.c_int]
    user32.GetSystemMetrics.restype = ctypes.c_int
    user32.GetAsyncKeyState.argtypes = [ctypes.c_int]
    user32.GetAsyncKeyState.restype = ctypes.c_short
    gdi32.CreateCompatibleDC.argtypes = [wintypes.HDC]
    gdi32.CreateCompatibleDC.restype = wintypes.HDC
    gdi32.CreateCompatibleBitmap.argtypes = [wintypes.HDC, ctypes.c_int, ctypes.c_int]
    gdi32.CreateCompatibleBitmap.restype = wintypes.HBITMAP
    gdi32.SelectObject.argtypes = [wintypes.HDC, wintypes.HGDIOBJ]
    gdi32.SelectObject.restype = wintypes.HGDIOBJ
    gdi32.BitBlt.argtypes = [wintypes.HDC, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                             wintypes.HDC, ctypes.c_int, ctypes.c_int, wintypes.DWORD]
    gdi32.BitBlt.restype = wintypes.BOOL
    gdi32.GetDIBits.argtypes = [wintypes.HDC, wintypes.HBITMAP, wintypes.UINT, wintypes.UINT,
                                ctypes.c_void_p, ctypes.c_void_p, wintypes.UINT]
    gdi32.GetDIBits.restype = ctypes.c_int
    gdi32.DeleteObject.argtypes = [wintypes.HGDIOBJ]
    gdi32.DeleteDC.argtypes = [wintypes.HDC]


class BITMAPINFOHEADER(ctypes.Structure):
    _fields_ = [("biSize", wintypes.DWORD), ("biWidth", wintypes.LONG), ("biHeight", wintypes.LONG),
                ("biPlanes", wintypes.WORD), ("biBitCount", wintypes.WORD),
                ("biCompression", wintypes.DWORD), ("biSizeImage", wintypes.DWORD),
                ("biXPelsPerMeter", wintypes.LONG), ("biYPelsPerMeter", wintypes.LONG),
                ("biClrUsed", wintypes.DWORD), ("biClrImportant", wintypes.DWORD)]


class Frame:
    """A captured image: BGRA bytes, top-down rows."""

    def __init__(self, w, h, data):
        self.w, self.h, self.data = w, h, data

    def rgb(self, x, y):
        i = (y * self.w + x) * 4
        d = self.data
        return d[i + 2], d[i + 1], d[i]


class Grabber:
    """Fast screen capture of one rectangle using GDI BitBlt."""

    SRCCOPY = 0x00CC0020

    def __init__(self, x, y, w, h):
        self.x, self.y, self.w, self.h = x, y, w, h
        self.hdc_screen = user32.GetDC(None)
        self.hdc_mem = gdi32.CreateCompatibleDC(self.hdc_screen)
        self.hbmp = gdi32.CreateCompatibleBitmap(self.hdc_screen, w, h)
        gdi32.SelectObject(self.hdc_mem, self.hbmp)
        self.bmi = BITMAPINFOHEADER()
        self.bmi.biSize = ctypes.sizeof(BITMAPINFOHEADER)
        self.bmi.biWidth = w
        self.bmi.biHeight = -h  # negative = top-down
        self.bmi.biPlanes = 1
        self.bmi.biBitCount = 32
        self.bmi.biCompression = 0  # BI_RGB
        self.buf = ctypes.create_string_buffer(w * h * 4)

    def grab(self):
        gdi32.BitBlt(self.hdc_mem, 0, 0, self.w, self.h, self.hdc_screen, self.x, self.y, self.SRCCOPY)
        gdi32.GetDIBits(self.hdc_mem, self.hbmp, 0, self.h, self.buf, ctypes.byref(self.bmi), 0)
        return Frame(self.w, self.h, self.buf.raw)

    def close(self):
        gdi32.DeleteObject(self.hbmp)
        gdi32.DeleteDC(self.hdc_mem)
        user32.ReleaseDC(None, self.hdc_screen)


def virtual_screen():
    return (user32.GetSystemMetrics(76), user32.GetSystemMetrics(77),
            user32.GetSystemMetrics(78), user32.GetSystemMetrics(79))


ULONG_PTR = ctypes.c_size_t


class KEYBDINPUT(ctypes.Structure):
    _fields_ = [("wVk", wintypes.WORD), ("wScan", wintypes.WORD), ("dwFlags", wintypes.DWORD),
                ("time", wintypes.DWORD), ("dwExtraInfo", ULONG_PTR)]


class MOUSEINPUT(ctypes.Structure):
    _fields_ = [("dx", wintypes.LONG), ("dy", wintypes.LONG), ("mouseData", wintypes.DWORD),
                ("dwFlags", wintypes.DWORD), ("time", wintypes.DWORD), ("dwExtraInfo", ULONG_PTR)]


class HARDWAREINPUT(ctypes.Structure):
    _fields_ = [("uMsg", wintypes.DWORD), ("wParamL", wintypes.WORD), ("wParamH", wintypes.WORD)]


class _INPUTUNION(ctypes.Union):
    _fields_ = [("ki", KEYBDINPUT), ("mi", MOUSEINPUT), ("hi", HARDWAREINPUT)]


class INPUT(ctypes.Structure):
    _anonymous_ = ("u",)
    _fields_ = [("type", wintypes.DWORD), ("u", _INPUTUNION)]


# Direction (drow, dcol) -> (key name, keyboard scan code)
KEYS = {(-1, 0): ("W", 0x11), (0, -1): ("A", 0x1E), (1, 0): ("S", 0x1F), (0, 1): ("D", 0x20)}


def press(direction):
    _, scan = KEYS[direction]
    arr = (INPUT * 2)()
    for i, flags in enumerate((0x0008, 0x0008 | 0x0002)):  # SCANCODE, SCANCODE|KEYUP
        arr[i].type = 1  # INPUT_KEYBOARD
        arr[i].ki = KEYBDINPUT(0, scan, flags, 0, 0)
    user32.SendInput(2, ctypes.byref(arr), ctypes.sizeof(INPUT))


def esc_pressed():
    return bool(user32.GetAsyncKeyState(0x1B) & 0x8000)


# --------------------------------------------------------------------------
# Board detection
# --------------------------------------------------------------------------

def is_border(r, g, b):
    # The board outline is a medium blue, e.g. (70, 106, 170).
    return b >= 120 and b - r >= 60 and b - g >= 35 and r < 130


def find_board(frame):
    """Return (left, top, right, bottom) of the blue board outline, or None."""
    w, h = frame.w, frame.h
    step = 2
    cols, rows = range(0, w, step), range(0, h, step)
    mask = [[is_border(*frame.rgb(x, y)) for x in cols] for y in rows]

    def longest(seq):
        best = cur = 0
        for v in seq:
            cur = cur + 1 if v else 0
            best = max(best, cur)
        return best

    row_runs = [longest(r) for r in mask]
    col_runs = [longest(mask[j][i] for j in range(len(rows))) for i in range(len(cols))]
    if not row_runs or max(row_runs) * step < 100:
        return None
    rmax, cmax = max(row_runs), max(col_runs)
    edge_rows = [j * step for j, v in enumerate(row_runs) if v >= 0.7 * rmax]
    edge_cols = [i * step for i, v in enumerate(col_runs) if v >= 0.7 * cmax]
    top, bottom = min(edge_rows), max(edge_rows) + step - 1
    left, right = min(edge_cols), max(edge_cols) + step - 1
    if right - left < 100 or bottom - top < 100:
        return None
    return left, top, right, bottom


def _median(vals):
    s = sorted(vals)
    return s[len(s) // 2]


def fit_lines(frame, a0, a1, b0, b1, vertical):
    """Find faint grid lines. Returns (origin, pitch) or None."""
    profile = []
    for a in range(a0, a1):
        samples = []
        for b in range(b0, b1, 3):
            r, g, bb = frame.rgb(a, b) if vertical else frame.rgb(b, a)
            samples.append(r + g + bb)
        profile.append(_median(samples))
    base = _median(profile)
    hits = [a0 + i for i, v in enumerate(profile) if v >= base + 6]
    centers, group = [], []
    for a in hits:
        if group and a - group[-1] > 1:
            centers.append(sum(group) / len(group))
            group = []
        group.append(a)
    if group:
        centers.append(sum(group) / len(group))
    if len(centers) < 5:
        return None
    pitch0 = _median([b - a for a, b in zip(centers, centers[1:])])
    if pitch0 < 6:
        return None
    good = [c for i, c in enumerate(centers)
            if (i > 0 and abs(c - centers[i - 1] - pitch0) < 0.25 * pitch0)
            or (i + 1 < len(centers) and abs(centers[i + 1] - c - pitch0) < 0.25 * pitch0)]
    if len(good) < 4:
        return None
    ks = [round((c - good[0]) / pitch0) for c in good]
    n = len(good)
    mk, mc = sum(ks) / n, sum(good) / n
    var = sum((k - mk) ** 2 for k in ks)
    if var == 0:
        return None
    pitch = sum((k - mk) * (c - mc) for k, c in zip(ks, good)) / var
    origin = mc - pitch * mk
    return origin, pitch


class Board:
    """Grid geometry in frame coordinates."""

    def __init__(self, ox, oy, px, py, n):
        self.ox, self.oy, self.px, self.py, self.n = ox, oy, px, py, n
        # 5 sample points per cell: centre + 4 around it
        self.samples = []
        for r in range(n):
            row = []
            for c in range(n):
                cx, cy = ox + (c + 0.5) * px, oy + (r + 0.5) * py
                dx, dy = px * 0.22, py * 0.22
                pts = [(cx, cy), (cx - dx, cy - dy), (cx + dx, cy - dy), (cx - dx, cy + dy), (cx + dx, cy + dy)]
                row.append([(int(x), int(y)) for x, y in pts])
            self.samples.append(row)

    def shifted(self, dx, dy):
        return Board(self.ox - dx, self.oy - dy, self.px, self.py, self.n)

    def __repr__(self):
        return (f"{self.n}x{self.n} grid, origin=({self.ox:.1f},{self.oy:.1f}), "
                f"cell={self.px:.2f}x{self.py:.2f}px")


def calibrate(frame, forced_n=None):
    rect = find_board(frame)
    if rect is None:
        raise RuntimeError("Could not find the blue board outline on screen.")
    left, top, right, bottom = rect
    pad = 3
    il, it, ir, ib = left + pad, top + pad, right - pad, bottom - pad
    fx = fit_lines(frame, il, ir, it + 10, ib - 10, vertical=True)
    fy = fit_lines(frame, it, ib, il + 10, ir - 10, vertical=False)
    if fx and fy and not forced_n:
        (ax, px), (ay, py) = fx, fy
        # walk the origin back to the first cell next to the outline
        ax -= int((ax - il) / px + 0.3) * px
        ay -= int((ay - it) / py + 0.3) * py
        n = round((ir - ax) / px)
        n2 = round((ib - ay) / py)
        if n != n2:
            n = max(n, n2)
        return Board(ax, ay, px, py, n), rect
    n = forced_n or 20
    px, py = (ir - il) / n, (ib - it) / n
    return Board(il, it, px, py, n), rect


# --------------------------------------------------------------------------
# Reading the board
# --------------------------------------------------------------------------

EMPTY, FOOD, SNAKE = 0, 1, 2


def classify(r, g, b):
    if r >= 150 and r - g >= 60 and r - b >= 30:
        return FOOD
    if g >= 90 and g - r >= 40 and g >= b:
        return SNAKE
    return EMPTY


def read_state(frame, board):
    """Return (head, snake_cells_set, food) or None if no snake is visible."""
    snake, food = [], None
    rgb = frame.rgb
    for r in range(board.n):
        for c in range(board.n):
            pts = board.samples[r][c]
            counts = [0, 0, 0]
            light = 0
            for x, y in pts:
                p = rgb(x, y)
                k = classify(*p)
                counts[k] += 1
                if k == SNAKE:
                    light = max(light, p[0] + p[1] + p[2])
            if counts[FOOD] >= 2:
                food = (r, c)
            elif counts[SNAKE] >= 2:
                snake.append(((r, c), light))
    if not snake:
        return None
    head = max(snake, key=lambda t: t[1])[0]  # the head is the lightest green square
    return head, {cell for cell, _ in snake}, food


# --------------------------------------------------------------------------
# The brain: Hamiltonian cycle with safe shortcuts
# --------------------------------------------------------------------------

def base_cycle(n):
    order = []
    for r in range(n):
        cols = range(1, n) if r % 2 == 0 else range(n - 1, 0, -1)
        order.extend((r, c) for c in cols)
    order.extend((r, 0) for r in range(n - 1, -1, -1))
    return order


def cycle_variants(n):
    base = base_cycle(n)
    m = n - 1
    transforms = [lambda r, c: (r, c), lambda r, c: (r, m - c), lambda r, c: (m - r, c),
                  lambda r, c: (m - r, m - c), lambda r, c: (c, r), lambda r, c: (c, m - r),
                  lambda r, c: (m - c, r), lambda r, c: (m - c, m - r)]
    out = []
    for t in transforms:
        cyc = [t(r, c) for r, c in base]
        out.append(cyc)
        out.append(cyc[::-1])
    return out


class Brain:
    def __init__(self, n):
        if n % 2:
            raise RuntimeError(f"Board is {n}x{n}; this bot needs an even-sized board.")
        self.n = n
        self.size = n * n
        self.order = None
        self.idx = None

    def pick_cycle(self, head, snake):
        """Choose the loop that best matches how the snake is lying right now."""
        best, best_score = None, -1
        for cyc in cycle_variants(self.n):
            idx = {cell: i for i, cell in enumerate(cyc)}
            h = idx[head]
            if cyc[(h + 1) % self.size] in snake:
                continue
            score = 0
            while score + 1 < len(snake) and cyc[(h - score - 1) % self.size] in snake:
                score += 1
            if score > best_score:
                best, best_score = cyc, score
        self.order = best
        self.idx = {cell: i for i, cell in enumerate(best)}

    def next_cell(self, head, snake, food):
        if self.order is None:
            self.pick_cycle(head, snake)
        size, idx, order = self.size, self.idx, self.order
        h = idx[head]

        def fwd(cell):
            return (idx[cell] - h) % size

        length = len(snake)
        d_tail = min((fwd(c) for c in snake if c != head), default=size)
        d_food = fwd(food) if food else None
        empty = size - length - (1 if food else 0)

        cut = d_tail - 4  # keep a safety gap behind the tail
        if empty < size // 2:
            cut = 0  # board half full: just follow the loop (tested fastest + safe)
        elif d_food is not None and d_food < d_tail:
            cut -= 1  # we are about to grow
            if (d_tail - d_food) * 4 > empty:
                cut -= 10
        cut = min(cut, d_food if d_food is not None else 1)

        r, c = head
        free = [nb for nb in ((r + dr, c + dc) for dr, dc in KEYS)
                if 0 <= nb[0] < self.n and 0 <= nb[1] < self.n and nb not in snake]
        best, best_d = order[(h + 1) % size], 1
        if best in snake and free:
            # Should not happen; if the screen read was odd, take the nearest free square on the loop.
            best = min(free, key=fwd)
            best_d = fwd(best)
        for nb in free:
            d = fwd(nb)
            if best_d < d <= cut:
                best, best_d = nb, d
        return best


# --------------------------------------------------------------------------
# Simulator (to prove the brain can finish the board)
# --------------------------------------------------------------------------

def simulate(games, n=20, seed=None):
    rng = random.Random(seed)
    wins, total_moves = 0, 0
    for g in range(games):
        mid = n // 2
        body = deque([(mid, mid - 1), (mid, mid), (mid, mid + 1)])  # tail ... head
        cells = set(body)

        def new_food():
            free = [(r, c) for r in range(n) for c in range(n) if (r, c) not in cells]
            return rng.choice(free) if free else None

        food = new_food()
        brain = Brain(n)
        moves, last_dir = 0, (0, 1)
        result = "?"
        while True:
            head = body[-1]
            nxt = brain.next_cell(head, cells, food)
            d = (nxt[0] - head[0], nxt[1] - head[1])
            if d == (-last_dir[0], -last_dir[1]):
                result = "reversed"
                break
            last_dir = d
            moves += 1
            if not (0 <= nxt[0] < n and 0 <= nxt[1] < n):
                result = "wall"
                break
            if nxt == food:
                body.append(nxt)
                cells.add(nxt)
                food = new_food()
                if food is None:
                    result = "WIN"
                    break
            else:
                tail = body.popleft()
                cells.discard(tail)
                if nxt in cells:
                    result = "crash"
                    break
                body.append(nxt)
                cells.add(nxt)
            if moves > 200000:
                result = "stuck"
                break
        score = len(body) - 3
        total_moves += moves
        wins += result == "WIN"
        print(f"game {g + 1}: {result}  score {score}/{n * n - 3}  moves {moves}")
    print(f"\n{wins}/{games} games won, average {total_moves / games:.0f} moves per game")


# --------------------------------------------------------------------------
# Main bot loop
# --------------------------------------------------------------------------

def load_image(path):
    try:
        from PIL import Image
    except ImportError:
        sys.exit("--test needs Pillow: py -m pip install pillow")
    im = Image.open(path).convert("RGB")
    w, h = im.size
    r, g, b = im.split()
    data = bytearray(w * h * 4)
    data[0::4], data[1::4], data[2::4] = b.tobytes(), g.tobytes(), r.tobytes()
    return Frame(w, h, bytes(data))


def show_grid(head, snake, food, n):
    for r in range(n):
        line = ""
        for c in range(n):
            cell = (r, c)
            line += "H " if cell == head else "o " if cell in snake else "* " if cell == food else ". "
        print("   " + line)


def run_test(path, forced_n):
    frame = load_image(path)
    board, rect = calibrate(frame, forced_n)
    print(f"Board outline: {rect}")
    print(f"Detected: {board}")
    state = read_state(frame, board)
    if not state:
        print("No snake found.")
        return
    head, snake, food = state
    print(f"Head {head}, length {len(snake)}, red square {food}")
    show_grid(head, snake, food, board.n)
    nxt = Brain(board.n).next_cell(head, snake, food)
    d = (nxt[0] - head[0], nxt[1] - head[1])
    print(f"First move would be: {KEYS[d][0]}")


def play(forced_n, delay):
    if not IS_WINDOWS:
        sys.exit("Playing needs Windows.")
    print(f"Click on the game window now (don't cover the board). Starting in {delay} s...")
    for i in range(delay, 0, -1):
        print(f"  {i}...")
        time.sleep(1)

    vx, vy, vw, vh = virtual_screen()
    g = Grabber(vx, vy, vw, vh)
    full = g.grab()
    g.close()
    print("Finding the board...")
    board, (l, t, r, b) = calibrate(full, forced_n)
    print(f"Found {board}")

    # From now on capture only the board area
    m = 4
    gx, gy, gw, gh = l - m, t - m, (r - l) + 2 * m, (b - t) + 2 * m
    grab = Grabber(vx + gx, vy + gy, gw, gh)
    board = board.shifted(gx, gy)

    brain = Brain(board.n)
    print("Playing! Press ESC to stop.\n")

    last_head, last_dir = None, None
    last_press_t, started = 0.0, False
    lost_since = None
    tick_times = deque(maxlen=30)
    last_tick_t = None
    best_len = 0
    warned = False
    try:
        while True:
            if esc_pressed():
                print("\nStopped (ESC).")
                break
            frame = grab.grab()
            state = read_state(frame, board)
            now = time.perf_counter()
            if state is None:
                lost_since = lost_since or now
                if now - lost_since > 2.0:
                    print("\nSnake not visible for 2 s - game over? Stopping.")
                    break
                continue
            lost_since = None
            head, snake, food = state

            if head == last_head:
                # Game may be waiting for its first key: keep nudging it.
                if not started and now - last_press_t > 1.0 and last_dir:
                    press(last_dir)
                    last_press_t = now
                if started and last_tick_t and now - last_tick_t > 3.0:
                    print("\nSnake stopped moving for 3 s - game over or paused? Stopping.")
                    break
                continue

            # ---- a new tick ----
            moved = None
            if last_head is not None:
                moved = (head[0] - last_head[0], head[1] - last_head[1])
                if moved not in KEYS:
                    moved = None  # missed a frame, direction unknown
                started = True
                if last_tick_t:
                    tick_times.append(now - last_tick_t)
                last_tick_t = now

            nxt = brain.next_cell(head, snake, food)
            want = (nxt[0] - head[0], nxt[1] - head[1])
            if want not in KEYS:
                print(f"\nConfused at {head} -> {nxt}; stopping.")
                break
            if not started or want != moved:
                press(want)
                last_press_t = now
            last_head, last_dir = head, want

            best_len = max(best_len, len(snake))
            tick_ms = 1000 * sum(tick_times) / len(tick_times) if tick_times else 0
            if not warned and len(tick_times) >= 10 and tick_ms < 90:
                warned = True
                print(f"\nWarning: the game moves every {tick_ms:.0f} ms. The screen only updates about"
                      " every 30 ms here, so the bot may react too late on turns.")
            sys.stdout.write(f"\rLength {len(snake):3d}  score {len(snake) - 3:3d}/{board.n ** 2 - 3}"
                             f"  tick {tick_ms:5.0f} ms   ")
            sys.stdout.flush()
            if len(snake) >= board.n ** 2 or (food is None and len(snake) >= board.n ** 2 - 1):
                print("\nBoard full - you win!")
                break
    finally:
        grab.close()
    print(f"Best length seen: {best_len}")


def main():
    ap = argparse.ArgumentParser(description="Screen-reading Snake bot (WASD).")
    ap.add_argument("--test", metavar="IMAGE", help="detect the board in a screenshot, press nothing")
    ap.add_argument("--simulate", type=int, metavar="GAMES", help="play games in a simulator")
    ap.add_argument("--grid", type=int, help="force the board size (e.g. 20) if detection is wrong")
    ap.add_argument("--delay", type=int, default=5, help="seconds to wait before starting (default 5)")
    args = ap.parse_args()

    if args.simulate:
        simulate(args.simulate, args.grid or 20)
    elif args.test:
        run_test(args.test, args.grid)
    else:
        play(args.grid, args.delay)


if __name__ == "__main__":
    main()
