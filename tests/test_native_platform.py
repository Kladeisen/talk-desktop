"""Platform seams do not accept arbitrary client addresses or physical scales."""
import importlib.util
from pathlib import Path
import sys
import pytest
path=Path(__file__).resolve().parents[1]/'companion'/'native_platform.py'
def module():
    assert path.exists(), 'native ownership/coordinate adapter is missing'
    spec=importlib.util.spec_from_file_location('native_platform',path)
    value=importlib.util.module_from_spec(spec);spec.loader.exec_module(value);return value

def test_reveal_selects_exact_desktop_ancestor_not_another_hermes():
    m=module()
    clients=[{'address':'0x123','pid':100,'class':'com.nousresearch.hermes','mapped':True}, {'address':'0x456','pid':200,'class':'com.nousresearch.hermes','mapped':True}]
    assert m.owner_window(clients,[300,200,50])=='0x456'
    assert m.owner_window(clients,[999,50]) is None
    assert m.owner_window(clients+[dict(clients[1],address='0x789')],[300,200,50]) is None
    assert m.owner_window([dict(clients[1],address='0x456;exec bad')],[200]) is None

@pytest.mark.parametrize('scale',[1,1.25,2])
def test_drag_uses_absolute_logical_displacement_without_double_scaling(scale):
    m=module()
    # Physical 1920x1080 outputs produce different logical monitor bounds.
    logical=(round(1920/scale),round(1080/scale))
    assert m.drag_margins((80,80),(100,200),(160,225),logical,(384,320))==(140,55)
    assert m.drag_margins((80,80),(100,200),(10000,-10000),logical,(384,320))==(logical[0]-384,logical[1]-320)
    # Free placement: the window may leave the screen on any side, but 40px of Pippa stays visible.
    pet=(140,80,293.6,246.4)
    far=m.drag_margins((80,80),(100,200),(10000,-10000),logical,(384,320),pet)
    assert far==(round(logical[0]-40-140),round(logical[1]-40-(320-246.4)))
    near=m.drag_margins((80,80),(100,200),(-10000,10000),logical,(384,320),pet)
    assert near==(round(40-293.6),round(40-(320-80)))
    assert near[0]<0 and near[1]<0, 'past the left and bottom edges too'
    assert m.drag_margins((80,80),(100,200),(160,225),logical,(384,320),pet)==(140,55), 'normal drags unchanged'


# hypr(): an inherited HYPRLAND_INSTANCE_SIGNATURE that is no longer a live instance
# (Hyprland restarted under a long-lived gateway) is dropped and re-resolved.
import json
import os
import subprocess


class FakeRun:
    """Stands in for subprocess.run; records each call and its env.

    A command run with a signature in `dead` fails like hyprctl does on a stale
    socket (exit 4, "Couldn't connect to ...")."""
    def __init__(self, instances, dead=()):
        self.instances = instances  # stdout text, or an exception to raise for `hyprctl -j instances`
        self.dead = set(dead)
        self.calls = []

    def __call__(self, argv, **kwargs):
        env = kwargs.get('env')
        self.calls.append((list(argv), dict(env) if env is not None else None))
        if list(argv) == ['hyprctl', '-j', 'instances']:
            if isinstance(self.instances, BaseException):
                raise self.instances
            return subprocess.CompletedProcess(argv, 0, stdout=self.instances, stderr='')
        if env and env.get('HYPRLAND_INSTANCE_SIGNATURE') in self.dead:
            raise subprocess.CalledProcessError(4, argv, output='', stderr="Couldn't connect")
        return subprocess.CompletedProcess(argv, 0, stdout='OUT', stderr='')

    def argvs(self):
        return [argv for argv, _ in self.calls]


CURSOR = ['hyprctl', '-j', 'cursorpos']
INSTANCES = ['hyprctl', '-j', 'instances']


def live_instances(*names, socket='wayland-1'):
    return json.dumps([{'instance': n, 'wl_socket': socket, 'pid': os.getpid()} for n in names])


def setup_hypr(monkeypatch, instances, signature: 'str | None' = 'sig_A', dead=(), display: 'str | None' = 'wayland-1'):
    m = module()
    fake = FakeRun(instances, dead)
    monkeypatch.setattr(m.subprocess, 'run', fake)
    if signature is None:
        monkeypatch.delenv('HYPRLAND_INSTANCE_SIGNATURE', raising=False)
    else:
        monkeypatch.setenv('HYPRLAND_INSTANCE_SIGNATURE', signature)
    if display is None:
        monkeypatch.delenv('WAYLAND_DISPLAY', raising=False)
    else:
        monkeypatch.setenv('WAYLAND_DISPLAY', display)
    return m, fake


def test_hypr_live_signature_spawns_only_the_command(monkeypatch):
    m, fake = setup_hypr(monkeypatch, live_instances('sig_A'), signature='sig_A')
    for _ in range(5):  # drag polls cursorpos repeatedly
        assert m.hypr('-j', 'cursorpos') == 'OUT'
    assert fake.argvs() == [CURSOR] * 5, 'happy path must not spawn `hyprctl instances`'
    assert all(env['HYPRLAND_INSTANCE_SIGNATURE'] == 'sig_A' for _, env in fake.calls)


def test_hypr_drops_stale_signature_and_re_resolves(monkeypatch):
    m, fake = setup_hypr(monkeypatch, live_instances('sig_B'), signature='sig_dead', dead={'sig_dead'})
    assert m.hypr('-j', 'cursorpos') == 'OUT'
    # Failed call, one probe (reused for the WAYLAND_DISPLAY lookup), then the retry.
    assert fake.argvs() == [CURSOR, INSTANCES, CURSOR]
    assert fake.calls[0][1]['HYPRLAND_INSTANCE_SIGNATURE'] == 'sig_dead'
    assert fake.calls[-1][1]['HYPRLAND_INSTANCE_SIGNATURE'] == 'sig_B'
    assert os.environ['HYPRLAND_INSTANCE_SIGNATURE'] == 'sig_dead', 'process env is not mutated'


def test_hypr_caches_re_resolved_signature(monkeypatch):
    m, fake = setup_hypr(monkeypatch, live_instances('sig_B'), signature='sig_dead', dead={'sig_dead'})
    m.hypr('-j', 'cursorpos')
    del fake.calls[:]
    for _ in range(3):
        assert m.hypr('-j', 'cursorpos') == 'OUT'
    assert fake.argvs() == [CURSOR] * 3, 'later calls reuse the resolved signature directly'
    assert all(env['HYPRLAND_INSTANCE_SIGNATURE'] == 'sig_B' for _, env in fake.calls)


def test_hypr_re_resolves_again_when_cached_signature_dies(monkeypatch):
    m, fake = setup_hypr(monkeypatch, live_instances('sig_B'), signature='sig_dead', dead={'sig_dead'})
    m.hypr('-j', 'cursorpos')
    fake.dead.add('sig_B')  # Hyprland restarted a second time
    fake.instances = live_instances('sig_C')
    del fake.calls[:]
    assert m.hypr('-j', 'cursorpos') == 'OUT'
    assert fake.argvs() == [CURSOR, INSTANCES, CURSOR]
    assert fake.calls[-1][1]['HYPRLAND_INSTANCE_SIGNATURE'] == 'sig_C'


def test_hypr_without_signature_resolves_once_by_display(monkeypatch):
    m, fake = setup_hypr(monkeypatch, live_instances('sig_B'), signature=None)
    m.hypr('-j', 'cursorpos')
    m.hypr('-j', 'cursorpos')
    assert fake.argvs() == [INSTANCES, CURSOR, CURSOR]
    assert all(env['HYPRLAND_INSTANCE_SIGNATURE'] == 'sig_B' for argv, env in fake.calls if argv == CURSOR)


def test_hypr_stale_signature_without_wayland_display_raises_instead_of_using_dead_one(monkeypatch):
    m, fake = setup_hypr(monkeypatch, live_instances('sig_B'), signature='sig_dead',
                         dead={'sig_dead'}, display=None)
    with pytest.raises(RuntimeError, match='Wayland display unavailable'):
        m.hypr('-j', 'cursorpos')


def test_hypr_live_signature_command_failure_is_raised_not_re_resolved(monkeypatch):
    m, fake = setup_hypr(monkeypatch, live_instances('sig_A', 'sig_B'), signature='sig_A', dead={'sig_A'})
    with pytest.raises(subprocess.CalledProcessError):
        m.hypr('-j', 'cursorpos')
    assert fake.argvs() == [CURSOR, INSTANCES], 'a live signature is kept; the real error surfaces'


@pytest.mark.parametrize('instances', [
    OSError('hyprctl missing'),
    subprocess.TimeoutExpired(['hyprctl', '-j', 'instances'], 1),
    subprocess.CalledProcessError(1, ['hyprctl', '-j', 'instances']),
    'not json{',
    json.dumps({'instance': 'sig_B'}),
    json.dumps('sig_B'),
], ids=['oserror', 'timeout', 'calledprocesserror', 'invalid-json', 'dict', 'string'])
def test_hypr_keeps_signature_when_probe_fails(monkeypatch, instances):
    m, fake = setup_hypr(monkeypatch, instances, signature='sig_A', dead={'sig_A'})
    with pytest.raises(subprocess.CalledProcessError) as raised:
        m.hypr('-j', 'cursorpos')
    assert raised.value.returncode == 4, 'the original command failure surfaces, not the probe error'
    assert fake.argvs() == [CURSOR, INSTANCES]
