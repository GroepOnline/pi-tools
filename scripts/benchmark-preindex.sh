#!/usr/bin/env bash
# Pre-index baseline (shell): build a cached file list once, then compare
# repeated queries against (1) full filesystem scans (rg/fd) and (2) the
# prebuilt list. Includes process/compute cost (child CPU, max RSS, spawned procs).
set -euo pipefail
REPO="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
WORKLOAD="${1:-$REPO}"
WARM="${WARM:-10}"
OUT="${2:-$REPO/scripts/benchmark-results/preindex-baseline.json}"
mkdir -p "$(dirname "$OUT")"
command -v rg >/dev/null && command -v fd >/dev/null && command -v python3 >/dev/null || {
  echo "need rg, fd, python3" >&2; exit 1; }

export BENCH_WORKLOAD="$WORKLOAD" BENCH_WARM="$WARM" BENCH_OUT="$OUT" BENCH_REPO="$REPO"
python3 - <<'PY'
import json,os,resource,statistics,subprocess,time
from pathlib import Path
workload=os.environ['BENCH_WORKLOAD']; warm=int(os.environ['BENCH_WARM'])
out=os.environ['BENCH_OUT']; repo=os.environ['BENCH_REPO']
content=["waitForScan","libfff_c","FileFinder","frecency","GrepOptions"]
names=["fff-api","benchmark-compare","watcher","Cargo.toml","sdk"]

def run(cmd,**k):
  return subprocess.run(cmd,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,**k)
def stats(v):
  v=sorted(v); n=len(v); p=max(0,min(n-1,round(0.95*n)-1))
  return {"n":n,"medianMs":statistics.median(v),"p95Ms":v[p],"minMs":v[0],"maxMs":v[-1],"meanMs":statistics.fmean(v)}
def rstats(samples):
  rs=[s for s in samples if s.get("resources")]
  if not rs: return None
  cpu=[r["resources"]["cpuPctOfWall"] for r in rs if "cpuPctOfWall" in r["resources"]]
  rss=[r["resources"]["maxRssKb"] for r in rs if r["resources"].get("maxRssKb")]
  return {
    "spawnedProcessesTotal": sum(r["resources"].get("spawnedProcesses",0) for r in rs),
    "medianCpuPctOfWall": statistics.median(cpu) if cpu else None,
    "medianChildMaxRssKb": statistics.median(rss) if rss else None,
    "maxChildMaxRssKb": max(rss) if rss else None,
  }

def timed_spawn(fn):
  ru0=resource.getrusage(resource.RUSAGE_CHILDREN)
  t=time.perf_counter(); fn(); ms=(time.perf_counter()-t)*1000
  ru1=resource.getrusage(resource.RUSAGE_CHILDREN)
  u=(ru1.ru_utime-ru0.ru_utime)*1000; s=(ru1.ru_stime-ru0.ru_stime)*1000
  return {"ms":ms,"resources":{"userMs":u,"sysMs":s,"maxRssKb":ru1.ru_maxrss,"cpuPctOfWall":((u+s)/ms*100) if ms>0 else None,"spawnedProcesses":1}}
def timed_self(fn):
  ru0=resource.getrusage(resource.RUSAGE_SELF)
  t=time.perf_counter(); fn(); ms=(time.perf_counter()-t)*1000
  ru1=resource.getrusage(resource.RUSAGE_SELF)
  u=(ru1.ru_utime-ru0.ru_utime)*1000; s=(ru1.ru_stime-ru0.ru_stime)*1000
  return {"ms":ms,"resources":{"userMs":u,"sysMs":s,"maxRssKb":ru1.ru_maxrss,"cpuPctOfWall":((u+s)/ms*100) if ms>0 else None,"spawnedProcesses":0,"inProcess":True}}

# index build (file list) — the pre-index cost
idx=timed_spawn(lambda: None)
t=time.perf_counter()
files=run(["fd","--hidden","--type","f","--exclude",".git",".",workload]).stdout.decode().splitlines()
index_ms=(time.perf_counter()-t)*1000
ru=resource.getrusage(resource.RUSAGE_CHILDREN)
index_res={"userMs":ru.ru_utime*1000,"sysMs":ru.ru_stime*1000,"maxRssKb":ru.ru_maxrss,"spawnedProcesses":1}

def rg_scan(q):
  ic=["-i"] if q==q.lower() else []
  run(["rg","--hidden","-F","-l","--glob","!.git/**",*ic,"--",q,workload])
def rg_pre(q):
  ic=["-i"] if q==q.lower() else []
  chunk=4000
  for i in range(0,len(files),chunk):
    run(["rg","-F","-l",*ic,"--",q,*files[i:i+chunk]])
def fd_scan(q):
  run(["fd","--hidden","--type","f","--exclude",".git","-F","-i","--",q,workload])
def list_filter(q):
  ql=q.lower(); n=0
  for p in files:
    if ql in p.lower(): n+=1
  return n

loadavg=Path("/proc/loadavg").read_text().split()[:3] if Path("/proc/loadavg").exists() else []
res={
  "schema":1,"kind":"preindex-shell-baseline",
  "workload":{"path":workload,
    "commit":run(["git","-C",workload,"rev-parse","--short","HEAD"]).stdout.decode().strip() or "unknown",
    "dirty":bool(run(["git","-C",workload,"status","--porcelain"]).stdout.decode().strip())},
  "environment":{"cpuCount":os.cpu_count(),"loadAvg":loadavg,"rg":run(["rg","--version"]).stdout.decode().splitlines()[0] if run(["rg","--version"]).stdout else None,"fd":run(["fd","--version"]).stdout.decode().splitlines()[0] if run(["fd","--version"]).stdout else None},
  "index":{"files":len(files),"buildMs":index_ms,"resources":index_res,"note":"fd file list cached in memory; content still read from disk per rg-preindex query"},
  "warm":warm,"lanes":{}
}

for q in content:
  f=timed_spawn(lambda q=q: rg_scan(q)); w=[timed_spawn(lambda q=q: rg_scan(q)) for _ in range(warm)]
  res["lanes"][f"rg-scan[{q}]"]={"kind":"content/no-index","firstMs":f["ms"],"warm":stats([s["ms"] for s in w]),"resourceSummary":rstats(w)}
  f=timed_spawn(lambda q=q: rg_pre(q)); w=[timed_spawn(lambda q=q: rg_pre(q)) for _ in range(warm)]
  res["lanes"][f"rg-preindex[{q}]"]={"kind":"content/preindexed-filelist","firstMs":f["ms"],"warm":stats([s["ms"] for s in w]),"resourceSummary":rstats(w)}
for q in names:
  f=timed_spawn(lambda q=q: fd_scan(q)); w=[timed_spawn(lambda q=q: fd_scan(q)) for _ in range(warm)]
  res["lanes"][f"fd-scan[{q}]"]={"kind":"filename/no-index","firstMs":f["ms"],"warm":stats([s["ms"] for s in w]),"resourceSummary":rstats(w)}
  f=timed_self(lambda q=q: list_filter(q)); w=[timed_self(lambda q=q: list_filter(q)) for _ in range(warm)]
  res["lanes"][f"list-filter[{q}]"]={"kind":"filename/preindexed-inmem","firstMs":f["ms"],"warm":stats([s["ms"] for s in w]),"resourceSummary":rstats(w)}

Path(os.path.dirname(out)).mkdir(parents=True,exist_ok=True)
Path(out).write_text(json.dumps(res,indent=2)+"\n")

def med(lanes,prefix): 
  m=[v["warm"]["medianMs"] for k,v in lanes.items() if k.startswith(prefix)]
  return statistics.median(m) if m else 0
def avgRss(lanes,prefix):
  m=[v["resourceSummary"]["medianChildMaxRssKb"] for k,v in lanes.items() if k.startswith(prefix) and v.get("resourceSummary") and v["resourceSummary"].get("medianChildMaxRssKb")]
  return statistics.median(m) if m else 0
print(f"pre-index shell baseline — {workload}")
print(f"commit {res['workload']['commit']}{' (dirty)' if res['workload']['dirty'] else ''}  files={len(files)}  index_build={index_ms:.2f} ms  warm={warm}  loadavg={' '.join(loadavg)}\n")
print(f"{'group':<34} {'median ms':>10} {'spawned/q':>10} {'~child RSS KB':>14}")
for label,pfx,spawn in [("content rg-scan (no index)","rg-scan[","1"),("content rg-preindex (file list)","rg-preindex[","1+"),("filename fd-scan (no index)","fd-scan[","1"),("filename list-filter (in-mem)","list-filter[","0")]:
  print(f"{label:<34} {med(res['lanes'],pfx):>10.3f} {spawn:>10} {avgRss(res['lanes'],pfx):>14.0f}")
print(f"\nartifact: {out}")

fff_art=Path(repo)/"scripts/benchmark-results/fff-vs-cli-fff-loop2.json"
if fff_art.exists():
  a=json.loads(fff_art.read_text()); lanes=a.get("fff",{}).get("lanes",{}); mmap=lanes.get("fff-mmap",{}); nom=lanes.get("fff-nommap",{})
  def g(obj,*ks):
    for k in ks:
      if not isinstance(obj,dict): return None
      obj=obj.get(k)
    return obj
  print("\ncompare (median ms / cost) — FFF from fff-vs-cli-fff-loop2.json:")
  for k,v,extra in [
    ("FFF mmap index (fresh, once)", g(mmap,"indexSummary","medianMs"), "in-proc, 0 search spawns"),
    ("FFF mmap warm (steady)", g(mmap,"warm","summary","medianMs"), f"in-proc, threads={g(mmap,'harnessThreads')} rss={g(mmap,'harnessResourceUsageDelta','maxRssKb')}KB"),
    ("FFF nommap warm", g(nom,"warm","summary","medianMs"), "in-proc, 0 search spawns"),
    ("rg-scan warm (no preindex, avg)", med(res['lanes'],"rg-scan["), "1 process/query + file IO"),
    ("rg-preindex warm (file list, avg)", med(res['lanes'],"rg-preindex["), "rg over cached list, still reads content"),
  ]:
    val=f"{v:>8.3f}" if isinstance(v,(int,float)) else f"{'n/a':>8}"
    print(f"  {k:<36} {val}  {extra}")
print("\nnote: ru_maxrss is KB on Linux. rg-preindex reuses cached paths but still reads file contents; FFF keeps an in-process warm index.")
PY
