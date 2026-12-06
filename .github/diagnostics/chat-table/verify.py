import re
import subprocess
import time
import xml.etree.ElementTree as ET

def adb(*args, **kwargs):
    return subprocess.check_output(['adb', *args], text=True, timeout=35, **kwargs)

def snapshot():
    adb('shell', 'uiautomator', 'dump', '/sdcard/chat-table.xml')
    return list(ET.fromstring(adb('shell', 'cat', '/sdcard/chat-table.xml')).iter('node'))

def id_is(node, name):
    return node.get('resource-id', '').endswith(name)

def bounds(node):
    return [int(n) for n in re.findall(r'\d+', node.get('bounds', ''))]

def present(nodes, label, viewport):
    l,t,r,b = viewport
    for node in nodes:
        if node.get('text') != label: continue
        x,y,u,v = bounds(node)
        if min(u,r) - max(x,l) >= 5 and min(v,b) - max(y,t) >= 5: return True
    return False

def locate(name):
    for _ in range(12):
        nodes = snapshot()
        node = next((n for n in nodes if id_is(n, name)), None)
        if node is not None: return nodes, bounds(node)
        time.sleep(2)
    for n in nodes:
        label = n.get('text') or n.get('content-desc') or n.get('resource-id')
        if label:
            print(f'UI {n.get("class")} {n.get("resource-id")} {label[:110]} {n.get("bounds")}', flush=True)
    # Some Fabric builds expose the native scroll view as its Android class
    # without copying the test ID into the Android accessibility snapshot.
    if name == 'chat-markdown-table-scroll':
        alternatives = [n for n in nodes if n.get('class','').endswith('HorizontalScrollView')]
        if len(alternatives) == 1:
            return nodes, bounds(alternatives[0])
    raise AssertionError(f'{name} not found in native UI')

def scroll_table(mode):
    nodes,(l,t,r,b) = locate('chat-markdown-table-scroll')
    assert r-l > 150 and b-t > 30, (mode, 'viewport bounds', l,t,r,b)
    clip = (l,t,r,b)
    view = next(n for n in nodes if bounds(n) == list(clip) and (id_is(n, 'chat-markdown-table-scroll') or n.get('class','').endswith('HorizontalScrollView')))
    print(f'{mode}: viewport={clip}, class={view.get("class")}, scrollable={view.get("scrollable")}', flush=True)
    assert present(nodes, 'FIRST', clip), (mode, 'first column missing before swipe')
    assert not present(nodes, 'LASTCOL', clip), (mode, 'fixture did not overflow')
    x, y = (l+r)//2, t+(b-t)//2
    for _ in range(5):
        adb('shell', 'input', 'swipe', str(r-32), str(y), str(l+32), str(y+18), '330')
        time.sleep(.4)
        if present(snapshot(), 'LASTCOL', clip):
            print(f'{mode}: horizontal swipe showed LASTCOL', flush=True)
            if mode == 'candidate':
                adb('shell', 'input', 'swipe', str(x), str(t+16), str(x), str(min(b+280,850)), '370')
                time.sleep(.4)
                test_nodes = snapshot()
                table = next((bounds(n) for n in test_nodes if id_is(n, 'chat-markdown-table-scroll') or n.get('class','').endswith('HorizontalScrollView')), None)
                assert table is None or abs(table[1]-t)>40, ('candidate vertical scroll did not move table',table,t)
                print('candidate: vertical swipe starting inside the table still moves the chat', flush=True)
            return True
    print(f'{mode}: LASTCOL remains outside the viewport after five swipes', flush=True)
    return False

baseline = scroll_table('baseline')
_, (l,t,r,b) = locate('mode-candidate')
adb('shell','input','tap',str((l+r)//2), str((t+b)//2))
time.sleep(1)
candidate = scroll_table('candidate')
print(f'Baseline={baseline}, Candidate={candidate}', flush=True)
assert candidate, 'candidate failed the real Android horizontal gesture'
