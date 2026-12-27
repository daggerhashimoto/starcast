#!/usr/bin/env python3
"""Measures an installed or built Starcast.app from the outside. It changes nothing in the app.

  measure.py launch <Starcast.app> [runs]   time from launch to a window on screen, and to the drawn page
  measure.py memory <pid>                   physical footprint of the app and of its WebKit helpers
  measure.py cpu <pid> <seconds>            CPU time that all of them use together

The helpers are not children of the app. The system knows which app is responsible for them, and that is
what counts here. The physical footprint is what Activity Monitor shows as "Memory". When the page was
drawn is what WebKit notes in the system's log: its first meaningful paint, before which the page is empty.
From then on it can be used, while the offers may still be on their way.
"""
import ctypes as C, datetime, subprocess, sys, time

lib = C.CDLL("/usr/lib/libSystem.dylib", use_errno=True)
cf = C.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
cg = C.CDLL("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics")

class Usage(C.Structure):  # rusage_info_v4
    _fields_ = [("uuid", C.c_uint8 * 16)] + [(n, C.c_uint64) for n in (
        "user_time", "system_time", "pkg_idle_wkups", "interrupt_wkups", "pageins", "wired_size", "resident_size",
        "phys_footprint", "proc_start_abstime", "proc_exit_abstime", "child_user_time", "child_system_time",
        "child_pkg_idle_wkups", "child_interrupt_wkups", "child_pageins", "child_elapsed_abstime",
        "diskio_bytesread", "diskio_byteswritten", "cpu_time_qos_default", "cpu_time_qos_maintenance",
        "cpu_time_qos_background", "cpu_time_qos_utility", "cpu_time_qos_legacy", "cpu_time_qos_user_initiated",
        "cpu_time_qos_user_interactive", "billed_system_time", "serviced_system_time", "logical_writes",
        "lifetime_max_phys_footprint", "instructions", "cycles", "billed_energy", "serviced_energy",
        "interval_max_phys_footprint", "runnable_time")]

class Timebase(C.Structure):
    _fields_ = [("numer", C.c_uint32), ("denom", C.c_uint32)]

timebase = Timebase()
lib.mach_timebase_info(C.byref(timebase))

def usage(pid):
    u = Usage()
    return u if lib.proc_pid_rusage(pid, 4, C.byref(u)) == 0 else None

def name(pid):
    buf = C.create_string_buffer(4096)
    lib.proc_pidpath(pid, buf, 4096)
    return buf.value.decode().rsplit("/", 1)[-1]

def family(app):
    """The app and every process that the system holds it responsible for."""
    pids = (C.c_int * 8192)()
    count = lib.proc_listallpids(pids, C.sizeof(pids))
    return [p for p in pids[:count] if p == app or lib.responsibility_get_pid_responsible_for_pid(p) == app]

def memory(app):
    rows = [(name(p), p, u.phys_footprint / 2**20) for p in family(app) if (u := usage(p))]
    for row in sorted(rows, key=lambda r: -r[2]):
        print(f"{row[2]:8.1f} MB  {row[0]} ({row[1]})")
    print(f"{sum(r[2] for r in rows):8.1f} MB  in total")

def cpu_ns(app):
    return {p: (u.user_time + u.system_time) * timebase.numer / timebase.denom for p in family(app) if (u := usage(p))}

def cpu(app, seconds):
    before, start = cpu_ns(app), time.monotonic()
    time.sleep(seconds)
    after, passed = cpu_ns(app), time.monotonic() - start
    total = 0
    for p, ns in after.items():
        share = (ns - before.get(p, 0)) / 1e9 / passed * 100
        total += share
        print(f"{share:7.2f} %  {name(p)} ({p})")
    print(f"{total:7.2f} %  of one core in total, over {passed:.0f} s")

for f, args, res in (("CFArrayGetCount", [C.c_void_p], C.c_long), ("CFArrayGetValueAtIndex", [C.c_void_p, C.c_long], C.c_void_p),
                     ("CFDictionaryGetValue", [C.c_void_p, C.c_void_p], C.c_void_p), ("CFRelease", [C.c_void_p], None),
                     ("CFNumberGetValue", [C.c_void_p, C.c_long, C.c_void_p], C.c_bool)):
    getattr(cf, f).argtypes, getattr(cf, f).restype = args, res
cg.CGWindowListCopyWindowInfo.argtypes, cg.CGWindowListCopyWindowInfo.restype = [C.c_uint32, C.c_uint32], C.c_void_p
KEYS = {k: C.c_void_p.in_dll(cg, k) for k in ("kCGWindowOwnerPID", "kCGWindowLayer", "kCGWindowNumber")}

def windows():
    """(pid, number) of each ordinary window that is on screen."""
    found, info = [], cg.CGWindowListCopyWindowInfo(1 | 16, 0)
    for i in range(cf.CFArrayGetCount(info)):
        entry, values = cf.CFArrayGetValueAtIndex(info, i), {}
        for key, ref in KEYS.items():
            number = C.c_int64()
            cf.CFNumberGetValue(cf.CFDictionaryGetValue(entry, ref), 4, C.byref(number))
            values[key] = number.value
        if values["kCGWindowLayer"] == 0:
            found.append((values["kCGWindowOwnerPID"], values["kCGWindowNumber"]))
    cf.CFRelease(info)
    return found

def pid_of(app):
    out = subprocess.run(["pgrep", "-nf", f"^{app}/Contents/MacOS/"], capture_output=True, text=True).stdout.split()
    return int(out[0]) if out else None

def drawn(pid):
    """When WebKit first drew the page of this app, in seconds since 1970."""
    log = subprocess.run(["/usr/bin/log", "show", "--last", "1m", "--style", "compact", "--predicate",
                          f'processID == {pid} AND subsystem == "com.apple.WebKit" AND category == "Layout"'],
                         capture_output=True, text=True).stdout
    line = next((l for l in log.splitlines() if "milestones=DidFirstMeaningfulPaint" in l), None)
    return line and datetime.datetime.strptime(line[:23], "%Y-%m-%d %H:%M:%S.%f").timestamp()

def launch(app, runs):
    windows_ms, pages_ms = [], []
    for run in range(runs):
        if pid_of(app):
            sys.exit("It is running already")
        start, start_clock = time.monotonic(), time.time()
        subprocess.run(["open", "-n", app], check=True)
        pid = None
        while time.monotonic() - start < 30:
            pid = pid or pid_of(app)
            if pid and any(owner == pid for owner, _ in windows()):
                break
            time.sleep(0.002)
        windows_ms.append((time.monotonic() - start) * 1000)
        time.sleep(4)
        page = drawn(pid)
        pages_ms.append((page - start_clock) * 1000 if page else float("nan"))
        print(f"run {run + 1}: window after {windows_ms[-1]:.0f} ms, page drawn after {pages_ms[-1]:.0f} ms", flush=True)
        subprocess.run(["osascript", "-e", f'tell application "{app}" to quit'], check=True)
        while pid_of(app):
            time.sleep(0.1)
        time.sleep(1)
    middle = lambda values: sorted(values)[len(values) // 2]
    print(f"median: window {middle(windows_ms):.0f} ms, page {middle(pages_ms):.0f} ms; "
          f"slowest: window {max(windows_ms):.0f} ms, page {max(pages_ms):.0f} ms")

if __name__ == "__main__":
    match sys.argv[1:]:
        case ["memory", pid]: memory(int(pid))
        case ["cpu", pid, seconds]: cpu(int(pid), float(seconds))
        case ["windows", pid]: print(*(n for p, n in windows() if p == int(pid)))
        case ["launch", app, *runs]: launch(app.rstrip("/"), int(runs[0]) if runs else 5)
        case _: sys.exit(__doc__)
