"""Records the real OpenCode screen in two terminals at once, without and with MemLocks: record.py OUT.json [model]
Every byte is kept with its time; replay.mjs turns the file into a GIF. Nothing is staged or edited."""
import base64, fcntl, json, os, pty, select, signal, struct, subprocess, sys, termios, time

HERE = os.path.dirname(os.path.abspath(__file__))
DIST = os.path.abspath(os.path.join(HERE, '../../dist'))
OUT, MODEL = sys.argv[1], (sys.argv[2:] or ['opencode/muse-ember-1.1-free'])[0]
REQUEST = 'Staff keep getting signed out. Change sessions to last 24 hours and run the tests.'
COLS, ROWS, LIMIT = 76, 36, 105
CONFIG = os.path.expanduser('~/.local/share/memlocks/demo')

def shop(memory):
    text = subprocess.run(['node', f'{DIST}/cli.js', 'demo', '--tour'], capture_output=True, text=True, check=True).stdout
    root = text.split('memory in ', 1)[1].split('\n', 1)[0]
    subprocess.run(['rm', '-rf', f'{root}/.git/memlocks' + ('/.state' if memory else '')], check=True)
    # A short, fixed name, so the picture does not show a random folder.
    place = f'/tmp/{"with-memory" if memory else "without-memory"}/tiny-shop'
    subprocess.run(['rm', '-rf', place], check=True)
    os.makedirs(os.path.dirname(place), exist_ok=True)
    os.rename(root, place)
    return place

def start(memory):
    root = shop(memory)
    plugin = [f'file://{DIST}/opencode.js'] if memory else []
    env = {**os.environ, 'PWD': root, 'TERM': 'xterm-256color', 'COLORTERM': 'truecolor', 'XDG_CONFIG_HOME': CONFIG, 'OPENCODE_DISABLE_CLAUDE_CODE': '1',
           'OPENCODE_CONFIG_CONTENT': json.dumps({'plugin': plugin, 'share': 'disabled', 'autoupdate': False})}
    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(root)
        os.execvpe('opencode', ['opencode', root, '-m', MODEL, '--prompt', REQUEST], env)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', ROWS, COLS, 0, 0))
    return {'memory': memory, 'root': root, 'pid': pid, 'fd': fd, 'log': [], 'last': time.time()}

began = time.time()
sides = [start(False), start(True)]
open_fds = {s['fd']: s for s in sides}
while open_fds and time.time() - began < LIMIT:
    for fd in select.select(list(open_fds), [], [], 0.5)[0]:
        side = open_fds[fd]
        try:
            data = os.read(fd, 65536)
        except OSError:
            data = b''
        if not data:
            del open_fds[fd]
            continue
        side['last'] = time.time()
        side['log'].append([round(time.time() - began, 3), base64.b64encode(data).decode()])
    # The screen moves as long as an agent works; both quiet for a while means both are done.
    if time.time() - began > 25 and all(time.time() - s['last'] > 9 for s in sides):
        break
for s in sides:
    try:
        os.kill(s['pid'], signal.SIGKILL)
        os.waitpid(s['pid'], 0)
    except (ProcessLookupError, ChildProcessError):
        pass
    s['diff'] = subprocess.run(['git', 'diff', '--', 'src'], cwd=s['root'], capture_output=True, text=True).stdout
    print('with memory' if s['memory'] else 'without memory', f"{s['log'][-1][0] if s['log'] else 0:.0f}s,", 'changed the code' if s['diff'] else 'left the code alone')
json.dump({'cols': COLS, 'rows': ROWS, 'model': MODEL, 'sides': [{k: s[k] for k in ('memory', 'log', 'diff')} for s in sides]}, open(OUT, 'w'))
