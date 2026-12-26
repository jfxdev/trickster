import tarfile,json,sys,hashlib,io,collections
t=tarfile.open(sys.argv[1]); raw=lambda d: t.extractfile('blobs/sha256/'+d.split(':')[1]).read()
ix=json.loads(raw(json.loads(t.extractfile('index.json').read())['manifests'][0]['digest']))
m=json.loads(raw([x for x in ix['manifests'] if x['platform']['architecture']=='amd64'][0]['digest']))
print('::notice title=layers::config '+m['config']['digest'][7:15]+' '+' '.join(l['digest'][7:15] for l in m['layers']))
for n in (1,4,10,12):
    l=m['layers'][n]; g=collections.defaultdict(lambda: [hashlib.sha256(),hashlib.sha256()])
    f=tarfile.open(fileobj=io.BytesIO(raw(l['digest'])))
    order=hashlib.sha256()
    for e in f:
        k='/'.join(e.name.strip('/').split('/')[:2 if n!=10 else 4]); data=f.extractfile(e).read() if e.isreg() else b''
        order.update(e.name.encode())
        g[k][0].update((e.name+str(len(data))).encode()+hashlib.sha256(data).digest()+str(e.linkname).encode()); g[k][1].update(f'{e.name}{e.mode}{e.uid}{e.gid}{e.mtime}{e.type}{sorted(e.pax_headers.items())}'.encode())
    s=f"L{n} order {order.hexdigest()[:6]} "+' '.join(f'{k}={a.hexdigest()[:5]}.{b.hexdigest()[:5]}' for k,(a,b) in sorted(g.items()))
    for i in range(0,len(s),3500): print(f'::notice title=L{n}::'+s[i:i+3500])
