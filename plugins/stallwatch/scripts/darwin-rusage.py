#!/usr/bin/env python3
"""macOS: CPU time and disk bytes of processes, for stallwatch's probe.

Usage: darwin-rusage.py <pid>...
Prints one line per readable pid: `<pid> <cpu clock ticks> <disk bytes>`,
where CPU is user plus system time of the process and of the children it has
waited for, in 1/100 s (Linux's clock ticks), and disk bytes are the bytes
the process read and wrote through the block layer (proc_pid_rusage,
RUSAGE_INFO_V2: ri_diskio_bytesread + ri_diskio_byteswritten). A pid that is
gone or not ours is left out. macOS keeps no count of the bytes moved by
read(2) and write(2) calls, so there is none here.

The time fields are in Mach absolute time units on Apple silicon and in
nanoseconds on Intel. The unit is found by reading this process's own
counter against time.process_time_ns(), so no table of machines is needed.

Kept to Python 3.8.
"""
import ctypes
import ctypes.util
import sys
import time

FIELDS = (
    "user_time", "system_time", "pkg_idle_wkups", "interrupt_wkups", "pageins",
    "wired_size", "resident_size", "phys_footprint", "proc_start_abstime", "proc_exit_abstime",
    "child_user_time", "child_system_time", "child_pkg_idle_wkups", "child_interrupt_wkups",
    "child_pageins", "child_elapsed_abstime", "diskio_bytesread", "diskio_byteswritten",
)
RUSAGE_INFO_V2 = 2


class RUsageInfoV2(ctypes.Structure):
    _fields_ = [("uuid", ctypes.c_uint8 * 16)] + [(f, ctypes.c_uint64) for f in FIELDS]


class Timebase(ctypes.Structure):
    _fields_ = [("numer", ctypes.c_uint32), ("denom", ctypes.c_uint32)]


def load(name, fallback):
    return ctypes.CDLL(ctypes.util.find_library(name) or fallback)


def main(argv):
    libproc = load("proc", "/usr/lib/libproc.dylib")
    libproc.proc_pid_rusage.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_void_p]
    libproc.proc_pid_rusage.restype = ctypes.c_int

    def rusage(pid):
        info = RUsageInfoV2()
        if libproc.proc_pid_rusage(pid, RUSAGE_INFO_V2, ctypes.byref(info)) != 0:
            return None
        return info

    tb = Timebase(1, 1)
    try:
        libc = load("c", "/usr/lib/libSystem.dylib")
        libc.mach_timebase_info(ctypes.byref(tb))
    except Exception:
        pass
    mach = tb.numer / tb.denom if tb.denom else 1.0

    # Which unit: compare our own counter with the CPU time Python measures.
    scale = 1.0
    me = rusage(__import__("os").getpid())
    if me is not None and mach != 1.0:
        raw = me.user_time + me.system_time
        ns = time.process_time_ns()
        if raw > 0 and ns > 0:
            scale = mach if abs(raw * mach - ns) < abs(raw - ns) else 1.0

    for arg in argv:
        try:
            pid = int(arg)
        except ValueError:
            continue
        info = rusage(pid)
        if info is None:
            continue
        t = info.user_time + info.system_time + info.child_user_time + info.child_system_time
        ticks = int(t * scale) // 10000000
        disk = info.diskio_bytesread + info.diskio_byteswritten
        sys.stdout.write("%d %d %d\n" % (pid, ticks, disk))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
