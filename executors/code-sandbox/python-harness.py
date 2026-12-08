import json
import os
import resource
import sys
import traceback
import types


def diagnostics_json(exc):
    parts = [f'{exc.msg} at line {exc.lineno or "?"}']
    if exc.text:
        parts.append(exc.text.strip()[:200])
    return json.dumps({'detail': '; '.join(parts), 'lineno': exc.lineno, 'offset': exc.offset})


def apply_limits(cpu_sec, memory_mb):
    resource.setrlimit(resource.RLIMIT_CPU, (cpu_sec, cpu_sec))
    resource.setrlimit(resource.RLIMIT_FSIZE, (0, 0))
    resource.setrlimit(resource.RLIMIT_NOFILE, (64, 64))
    try:
        memory_bytes = memory_mb * 1024 * 1024
        current, _ = resource.getrlimit(resource.RLIMIT_AS)
        if memory_bytes >= 32 * 1024 * 1024 and (memory_bytes < current or current == resource.RLIM_INFINITY):
            resource.setrlimit(resource.RLIMIT_AS, (memory_bytes, memory_bytes))
    except (ValueError, OSError):
        pass


def dup_fd(fd):
    try:
        return os.dup(fd)
    except OSError:
        return None


ORIG_STDOUT_FD = dup_fd(1)
ORIG_STDERR_FD = dup_fd(2)


def write_fd(fd, fallback, text):
    if fd is not None:
        try:
            os.write(fd, text.encode('utf-8', 'replace'))
            return
        except (OSError, ValueError):
            pass
    try:
        fallback.write(text)
        fallback.flush()
    except (OSError, ValueError, AttributeError):
        pass


def write_out(text):
    write_fd(ORIG_STDOUT_FD, sys.stdout, text)


def write_err(text):
    write_fd(ORIG_STDERR_FD, sys.stderr, text)


def format_value(value):
    if isinstance(value, str):
        return value
    try:
        return json.dumps(value)
    except (TypeError, ValueError):
        return str(value)


def run_entrypoint(source, entrypoint):
    namespace = {'__name__': '<student>'}
    try:
        exec(compile(source, '<student>', 'exec'), namespace)
    except SystemExit:
        write_err('student code exited before entrypoint call\n')
        raise SystemExit(71)
    fn = namespace.get(entrypoint)
    if not callable(fn):
        write_err(f'entrypoint {entrypoint!r} is not defined\n')
        raise SystemExit(69)
    try:
        stdin_text = sys.stdin.read()
    except OSError:
        stdin_text = ''
    value = fn(stdin_text)
    if value is not None:
        try:
            sys.stdout.flush()
        except (OSError, ValueError, AttributeError):
            pass
        write_out(format_value(value))


def syntax_check(source):
    try:
        compile(source, '<student>', 'exec')
    except SyntaxError as exc:
        write_err(diagnostics_json(exc) + '\n')
        return 65
    except (ValueError, RecursionError, MemoryError) as exc:
        detail = f'{type(exc).__name__}: {exc}'
        write_err(json.dumps({'detail': detail[:2000], 'lineno': None, 'offset': None}) + '\n')
        return 65
    return 0


def report_memory(meta_fd, meta_nonce):
    if meta_fd is None:
        return
    usage = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    usage_kb = usage // 1024 if sys.platform == 'darwin' else usage
    try:
        os.write(meta_fd, f'\nMGKYO_RSS_{meta_nonce}={usage_kb}\n'.encode('ascii'))
    except (OSError, ValueError):
        pass


def main(argv):
    def require_argc(n):
        if len(argv) < n:
            write_err('harness misconfigured\n')
            raise SystemExit(70)

    require_argc(3)
    if argv[1] == 'check':
        require_argc(5)
        apply_limits(int(argv[3]), int(argv[4]))
        with open(argv[2], 'r', encoding='utf-8') as handle:
            return syntax_check(handle.read())
    require_argc(6)
    apply_limits(int(argv[4]), int(argv[5]))
    if os.path.getsize(argv[2]) == 0:
        return 0
    with open(argv[2], 'r', encoding='utf-8') as handle:
        source = handle.read()
    sys.argv = ['<student>']
    sys.modules['__main__'] = types.ModuleType('__main__')
    # os.kill is not covered by any rlimit; student code must not signal the host (A8-02).
    def blocked_kill(pid, sig, *rest):
        raise PermissionError('os.kill is blocked inside the student sandbox')
    os.kill = blocked_kill
    if hasattr(os, 'killpg'):
        os.killpg = blocked_kill
    if argv[3] == 'entry':
        require_argc(7)
        if not argv[6].isidentifier():
            write_err('invalid entrypoint\n')
            return 70
        run_entrypoint(source, argv[6])
    else:
        exec(compile(source, '<student>', 'exec'), {'__name__': '__main__'})
    return 0


def format_student_error(exc):
    frames = [frame for frame in traceback.extract_tb(exc.__traceback__) if frame.filename == '<student>']
    return ''.join(['Traceback (most recent call last):\n', *traceback.format_list(frames), *traceback.format_exception_only(type(exc), exc)])


def supervised():
    meta_nonce = os.environ.pop('MGKYO_META_NONCE', '')
    meta_fd = dup_fd(3)
    try:
        os.close(3)
    except OSError:
        pass
    try:
        try:
            return main(sys.argv)
        except SystemExit:
            raise
        except BaseException as exc:
            write_err(format_student_error(exc))
            return 65
    finally:
        report_memory(meta_fd, meta_nonce)


if __name__ == '__main__':
    sys.exit(supervised())
