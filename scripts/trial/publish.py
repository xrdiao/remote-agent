"""User timer on the official release host. No credentials in CI or in artifacts."""
import hashlib, json, os, re, subprocess, tempfile, time
from pathlib import Path

core, release = 'xrdiao/ra-core', 'xrdiao/ra-release'
state = Path.home()/'.local/state/ra-trial-publisher'
git = ['git','-c','credential.helper=','-c','credential.helper=!gh auth git-credential']
os.environ.update(GIT_TERMINAL_PROMPT='0', GH_PROMPT_DISABLED='1')
# Both the source snapshot and the temporary release clone use the owner identity.
for role in ('AUTHOR', 'COMMITTER'):
    os.environ['GIT_'+role+'_NAME']='xrdiao'
    os.environ['GIT_'+role+'_EMAIL']='149466286+xrdiao@users.noreply.github.com'
os.umask(0o077)


def cmd(*args, cwd=None, env=None, data=None):
    return subprocess.check_output(args, text=True, cwd=cwd, env=env, input=data).strip()


def api(route):
    return json.loads(cmd('gh','api','repos/'+route))


def require(ok, reason):
    if not ok:
        raise RuntimeError(reason)


def active():
    pid=cmd('systemctl','--user','show','ra-kernel.service','-p','MainPID','--value')
    receipt=json.loads(Path('/proc',pid,'cwd','ra-release.json').read_text())
    sha=receipt['commit']
    require(not receipt.get('candidate') and re.fullmatch('[a-f0-9]{40}',sha),'not formal')
    tag,=[t for t in cmd('git','tag','--points-at',sha).splitlines() if re.fullmatch('v[0-9]+',t)]
    cmd('git','merge-base','--is-ancestor',sha,'main')
    cmd('git','cat-file','-e',f'main:docs/repair/{tag}-live-release.md')
    return tag,sha


def snapshot(source):
    url='https://github.com/'+core+'.git'
    cmd(*git,'fetch','--no-tags','--no-write-fetch-head',url,'refs/heads/dev:refs/remotes/ra-core/dev')
    prev=cmd('git','rev-parse','refs/remotes/ra-core/dev')
    # Explicit product scope, no private history, local QA, deployment state or untracked files.
    scopes='.gitignore LICENSE package.json package-lock.json README.md README.en.md android ios app cli crates deploy lib schemas scripts server skill test ubuntu_start window_start docs/refactor/arch-baseline.json docs/refactor/arch-whitelist.json'
    with tempfile.TemporaryDirectory() as tmp:
        env=dict(os.environ,GIT_INDEX_FILE=tmp+'/index')
        cmd('git','read-tree','--empty',env=env)
        rows=cmd('git','ls-tree','-r',source,'--',*scopes.split()).splitlines()
        rows=[r for r in rows if '\tscripts/trial/' not in r]
        rows+=cmd('git','ls-tree','-r','dev','--','scripts/trial','.github/workflows/trial.yml','docs/repair/trial-distribution.md').splitlines()
        require(all(r.startswith(('100644 ','100755 ')) for r in rows),'non-file in source')
        cmd('git','update-index','--index-info',data='\n'.join(rows)+'\n',env=env)
        tree=cmd('git','write-tree',env=env)
    if tree==cmd('git','rev-parse',prev+'^{tree}'):
        return prev
    # Keep independent changes on the remote dev branch intact.
    known=state/'published.json'
    if known.exists():
        base=json.loads(known.read_text())['core']
        changed=cmd('git','diff','--name-only',base,prev,'--',*scopes.split(),':(exclude)scripts/trial').splitlines()
        for file in changed:
            require(not cmd('git','diff','--name-only',prev,tree,'--',file),'reconcile remote dev first: '+file)
    sha=cmd('git','commit-tree',tree,'-p',prev,'-m','Accepted RD '+source)
    cmd(*git,'push',url,sha+':refs/heads/dev')
    cmd('git','update-ref','refs/remotes/ra-core/dev',sha,prev)
    return sha


def synchronize(work,meta,sha):
    build=meta['build']
    args=['-R',release]
    def gh(*a):
        return cmd('gh','release',*a,*args)
    def find():
        return next((r for r in api(release+'/releases') if r['tag_name']==build),None)
    with tempfile.TemporaryDirectory() as tmp:
        dest=Path(tmp)
        cmd(*git,'clone','-q','--depth=1','https://github.com/'+release+'.git',tmp)
        def push(*files):
            cmd('git','add','--',*files,cwd=tmp)
            if cmd('git','status','--porcelain',cwd=tmp):
                cmd('git','commit','-qm','RallyDeck '+build,cwd=tmp)
                cmd(*git,'push','origin','HEAD:main',cwd=tmp)
        (dest/'README.md').write_text(cmd('git','show',sha+':scripts/trial/README.md')+'\n')
        push('README.md')
        body='# RallyDeck '+build+'\n\nWindows 和 Linux x64 内部试用。安装和升级见仓库首页。\n\nSHA-256\n\n'
        if any(p.get('legacy') for p in meta['packages']):
            body+='首次安装请选择 RD 开头的包。RA 前缀仅用于旧版自动升级，内容与对应的 RD 包完全相同。\n\n'
        body+=''.join('- '+p['archive']+'  '+p['sha256']+'\n' for p in meta['packages'])
        if not find():
            gh('create',build,'--target','main','--draft','--title','RallyDeck '+build,'--notes',body)
        row=find()
        for delay in (1,2,4,8):
            if row: break
            time.sleep(delay)
            row=find()
        require(row is not None,'draft not visible yet')
        def hashes(r):
            return {a['name']:a.get('digest') for a in r['assets']}
        expected={p['archive']:'sha256:'+p['sha256'] for p in meta['packages']}
        for name,value in expected.items():
            if hashes(row).get(name)!=value:
                require(row['draft'],'immutable release')
                gh('upload',build,str(work/name),'--clobber')
        for delay in (1,2,4,8):
            if hashes(api(release+'/releases/'+str(row['id'])))==expected: break
            time.sleep(delay)
        else:
            raise RuntimeError('GitHub digest mismatch')
        if row['draft']:
            gh('edit',build,'--draft=false','--latest')
        for delay in (1,2,4,8):
            time.sleep(delay)
            try:
                if api(release+'/releases/latest')['tag_name']==build: break
            except subprocess.CalledProcessError:
                continue
        else:
            raise RuntimeError('latest not verified')
        (dest/'latest.json').write_text(json.dumps(meta,indent=2)+'\n')
        (dest/'versions').mkdir(exist_ok=True)
        history='versions/'+build+'.md'
        (dest/history).write_text(body)
        push('latest.json',history)


def main():
    tag,source=active()
    state.mkdir(parents=True,exist_ok=True)
    marker=state/'published.json'
    if marker.exists() and int(json.loads(marker.read_text())['version'][1:])>=int(tag[1:]):
        return
    for name in (core,release):
        repo=api(name)
        require(repo['private'] and repo['full_name']==name and repo['permissions']['push'],name)
    sha=snapshot(source)
    runs=api(core+'/actions/workflows/trial.yml/runs?branch=dev&head_sha='+sha)['workflow_runs']
    if not runs:
        cmd('gh','workflow','run','trial.yml','--ref','dev','-R',core)
        return
    job=runs[0]
    require(job['head_sha']==sha and job['event'] in ('workflow_dispatch','push'),'unexpected run')
    if job['status']!='completed':
        print('Building',job['id'])
        return
    require(job['conclusion']=='success',job['html_url'])
    build=f"{tag}.{job['run_number']}.{job['run_attempt']}"
    work=state/build
    work.mkdir(exist_ok=True)
    meta=dict(product='RallyDeck',short_name='RD',build=build,version=tag,packages=[])
    for system,osname,suffix in [('Linux','linux','tar.gz'),('Windows','windows','zip')]:
        name=f'RD-{build}-{osname}-x64.{suffix}'
        file=work/name
        if not file.exists() or not (work/(osname+'.json')).exists():
            with tempfile.TemporaryDirectory(dir=work) as tmp:
                cmd('gh','run','download',str(job['id']),'-R',core,'-n','trial-'+system,'-D',tmp)
                for entry in [name,osname+'.json']:
                    (Path(tmp)/entry).replace(work/entry)
        record=json.loads((work/(osname+'.json')).read_text())
        digest=hashlib.sha256(file.read_bytes()).hexdigest()
        require(record==dict(build=build,os=osname,arch='x64',archive=name,commit=sha,sha256=digest,bytes=file.stat().st_size),'artifact mismatch')
        del record['commit']
        record['url']=f'https://github.com/{release}/releases/download/{build}/{name}'
        meta['packages'].append(record)
    # The v625.3.1 updater resolves an exact RA- asset name. Keep identical
    # aliases in the transition release without changing the new RD launcher.
    if tag=='v625':
        for pkg in list(meta['packages']):
            alias='RA-'+pkg['archive'][3:]
            (work/alias).unlink(missing_ok=True)
            os.link(work/pkg['archive'],work/alias)
            meta['packages'].append(dict(pkg,archive=alias,legacy=True))
    require(active()==(tag,source) and api(release)['private'],'deployment or access changed')
    synchronize(work,meta,sha)
    marker.write_text(json.dumps(dict(version=tag,source=source,core=sha,build=build)))
    print('Published',build)


if __name__=='__main__':
    main()
