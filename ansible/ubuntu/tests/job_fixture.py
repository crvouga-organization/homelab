"""What `runtime` of the disposable VM does with jobs no agent started: one
over SSH that outgrows its limit, a container and a step of `docker build`."""
import json
import time

SLICE = '/user.slice/user-docker.slice/'

# Runs in the session itself. The small limit stands in for the declared one,
# which would take most of the guest's memory and swap to reach.
RUNAWAY = '''import json, subprocess, sys, time
from pathlib import Path
score = Path('/proc/self/oom_score_adj')
group = Path('/sys/fs/cgroup' + Path('/proc/self/cgroup').read_text().strip().split('::', 1)[1])
assert group.name.startswith('session-'), group
began = score.read_text().strip()
memory = int(Path('/proc/meminfo').read_text().split()[1]) * 1024
share = round(int((group / 'memory.max').read_text()) * 100 / memory)
swap = int((group / 'memory.swap.max').read_text()) >> 20
deadline = time.monotonic() + 20
while score.read_text().strip() != sys.argv[1]:
    assert time.monotonic() < deadline, f'the pressure guard left the job at {score.read_text().strip()}'
    time.sleep(0.5)
subprocess.run(['sudo', 'systemctl', 'set-property', '--runtime', group.name, 'MemoryMax=96M', 'MemorySwapMax=0'], check=True)
job = "x = bytearray(256 << 20)\\nfor page in range(0, len(x), 4096): x[page] = 1"
ended = subprocess.run([sys.executable, '-c', job], timeout=30).returncode
print(json.dumps(dict(began=began, share=share, swap=swap, ended=ended)))
'''


# An image of the guest's own static busybox, and a build that waits.
IMAGE = '''mkdir -p image/bin build && cp /usr/bin/busybox image/bin/
for name in sh awk sleep; do ln -sf busybox image/bin/$name; done
tar -C image -c . | docker import - fixture-base
printf 'FROM fixture-base\\nRUN sleep 41.5\\n' > build/Dockerfile'''

# Takes a mebibyte at a time. What it prints keeps the engine busy.
GROW = '''awk 'BEGIN { s = "x"; while (length(s) < 1048576) s = s s
while (1) { a[n++] = s n; print substr(s, 1, 4096) } }\''''


def placed(ssh, run, find, score):
    """The group of the process `find` prints, once the guard ranked it."""
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        seen = run(ssh + [f'p=$({find}) && [ -n "$p" ] && cat /proc/$p/oom_score_adj && cut -d: -f3- /proc/$p/cgroup || true']).stdout.split()
        if seen[:1] == [str(score)]:
            return seen[1]
        time.sleep(1)
    raise AssertionError(f'the pressure guard did not rank the process of `{find}`: {seen}')


def container_limit(ssh, run, name):
    """What a container may take, in MiB and in percent of the guest's memory."""
    limit, memory = run(ssh + [f"""cat /sys/fs/cgroup{SLICE}docker-$(docker inspect --format '{{{{.Id}}}}' {name}).scope/memory.max
awk '/^MemTotal/ {{ print $2 * 1024 }}' /proc/meminfo"""]).stdout.split()
    return int(limit) >> 20, round(int(limit) * 100 / int(memory))


def outgrow_the_slice(ssh, run, limits):
    """What takes all the slice may have ends, and soon: the engine beside it
    keeps its memory. Without that the kernel takes the engine's program pages
    back as fast as it reads them, for minutes, and ends nothing meanwhile."""
    main = 'systemctl show docker.service -p MainPID --value'
    engine = run(ssh + [main]).stdout.strip()
    limit = 'sudo systemctl set-property --runtime user-docker.slice MemoryMax={} MemorySwapMax={}'
    run(ssh + [limit.format('512M', 0)])
    try:
        for _ in range(5):
            job = run(ssh + [f'docker run --rm --network none fixture-base {GROW} > /dev/null; echo $?'],
                      timeout=60).stdout.strip()
            assert job == '137', f'the container ended with {job}'
    finally:
        run(ssh + [limit.format(f"{limits['maxPercent']}%", f"{limits['swapMiB']}M")])
    assert run(ssh + [main]).stdout.strip() == engine, 'the kernel ended the Docker engine'


def test_jobs(ssh, run, policy, server_pid):
    """T3 and SSH outlive a job that takes all it can, whoever started it."""
    limits, score = policy['agentSlice'], policy['jobOomScoreAdjust']
    before = server_pid()
    run(ssh + ['cat > runaway-job.py'], input=RUNAWAY)
    job = json.loads(run(ssh + [f'python3 runaway-job.py {score}'], timeout=90).stdout)
    assert (job['share'], job['swap']) == (limits['maxPercent'], limits['swapMiB']), job
    assert job['ended'] == -9, f'the kernel did not end the job at its limit: {job}'

    engine = placed(ssh, run, 'systemctl show docker.service -p MainPID --value', -1000)
    assert engine == f'{SLICE}docker.service', f'the Docker engine runs in {engine}'
    run(ssh + [IMAGE])
    start = 'docker run --detach --rm --network none --name'
    run(ssh + [f'{start} fixture-job fixture-base sleep 60 && {start} fixture-small --memory 64m fixture-base sleep 60'])
    try:
        group = placed(ssh, run, "docker inspect --format '{{.State.Pid}}' fixture-job", score)
        assert group.startswith(f'{SLICE}docker-'), group
        # A limit somebody gave a container has to survive this.
        run(ssh + ['sudo systemctl daemon-reload'])
        _, share = container_limit(ssh, run, 'fixture-job')
        assert f'{share}%' == policy['containerMemoryMax'], f'a container may take {share}% of the memory'
        given, _ = container_limit(ssh, run, 'fixture-small')
        assert given == 64, f'a container given 64 MiB may take {given} MiB'
        run(ssh + ['nohup docker build --no-cache build > build.log 2>&1 < /dev/null &'])
        group = placed(ssh, run, 'pgrep -x -f "sleep 41.5"', score)
        assert group.startswith(SLICE), group
        outgrow_the_slice(ssh, run, limits)
    finally:
        # The brackets keep pkill from matching the shell it runs in.
        run(ssh + ['docker rm --force fixture-job fixture-small; pkill -f "[d]ocker build" || true'])
    assert server_pid() == before, 'T3 was restarted'
    print('A runaway job over SSH ended at its limit, and containers and builds are held to theirs, with T3, SSH and the Docker engine untouched', flush=True)
