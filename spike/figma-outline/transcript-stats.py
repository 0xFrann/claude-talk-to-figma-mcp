#!/usr/bin/env python3
"""How much do today's Figma calls cost agents? Reads Claude Code transcripts (local only),
counts calls, tokens (chars/4) and latency per ClaudeTalkToFigma tool, and repeated reads."""
import re, json, os, sys, collections, statistics as st, datetime as dt
# usage: transcript-stats.py [--until <ISO time>] <folder>...   (--until makes a run repeatable: calls started later are left out)
args=sys.argv[1:]; until=None
if args and args[0]=="--until": until=args[1]; args=args[2:]
roots=[os.path.expanduser(p) for p in args]
P="mcp__ClaudeTalkToFigma__"
seen=set(); rows=[]
for root in roots:
  for d,_,fs in os.walk(root):
    for f in fs:
      if not f.endswith(".jsonl"): continue
      p=os.path.join(d,f); uses={}
      try: fh=open(p,errors="ignore")
      except OSError: continue
      for line in fh:
        if P not in line and "tool_result" not in line: continue
        try: o=json.loads(line)
        except ValueError: continue
        c=(o.get("message") or {}).get("content") if isinstance(o.get("message"),dict) else None
        if not isinstance(c,list): continue
        for b in c:
          if not isinstance(b,dict): continue
          if b.get("type")=="tool_use" and str(b.get("name","")).startswith(P):
            uses[b["id"]]=(b["name"][len(P):],b.get("input") or {},o.get("timestamp"))
          elif b.get("type")=="tool_result" and b.get("tool_use_id") in uses and b["tool_use_id"] not in seen:
            seen.add(b["tool_use_id"]); n,i,t0=uses[b["tool_use_id"]]
            r=b.get("content"); 
            if isinstance(r,list): txt="".join(x.get("text","") for x in r if isinstance(x,dict)); img=any(x.get("type")=="image" for x in r if isinstance(x,dict))
            else: txt=str(r or ""); img=False
            try: ms=(dt.datetime.fromisoformat(o["timestamp"].replace("Z","+00:00"))-dt.datetime.fromisoformat(t0.replace("Z","+00:00"))).total_seconds()
            except Exception: ms=None
            rows.append((p,n,json.dumps(i,sort_keys=True),len(txt)//4,ms,img,t0,"Error" in txt[:60],(re.search(r'"type":\s*"([A-Z_]+)"',txt) or [None,""])[1]))
if until: rows=[r for r in rows if r[6] and r[6]<=until]
print("calls",len(rows),"sessions",len({r[0] for r in rows}),"from",min(r[6] for r in rows if r[6]),"to",max(r[6] for r in rows if r[6]))
tot=sum(r[3] for r in rows); g=collections.defaultdict(list)
for r in rows: g[r[1]].append(r)
print("tokens total",tot)
print(f"{'tool':28}{'calls':>7}{'tokens':>10}{'share':>7}{'p50tok':>8}{'p95tok':>8}{'p50s':>7}{'p95s':>7}{'err':>6}")
q=lambda a,x: sorted(a)[min(len(a)-1,int(len(a)*x))] if a else 0
for n,v in sorted(g.items(),key=lambda kv:-sum(r[3] for r in kv[1]))[:32]:
  t=[r[3] for r in v]; s=[r[4] for r in v if r[4] is not None]
  print(f"{n:28}{len(v):7}{sum(t):10}{sum(t)/tot:7.1%}{q(t,.5):8}{q(t,.95):8}{q(s,.5):7.1f}{q(s,.95):7.1f}{sum(r[7] for r in v):6}")
# repeated identical reads: same session, and across sessions the same UTC day
W=lambda n: n.startswith(("get_","find_","scan_")) 
def rep(key):
  s=set();c=k=0
  for r in sorted(rows,key=lambda r:r[6] or ""):
    if not W(r[1]): continue
    x=key(r)
    if x in s: c+=1;k+=r[3]
    s.add(x)
  return c,k
print("reads",sum(W(r[1]) for r in rows),"tokens",sum(r[3] for r in rows if W(r[1])))
print("identical repeat, same session (calls, tokens)",rep(lambda r:(r[0],r[1],r[2])))
print("identical repeat, any session same day",rep(lambda r:((r[6] or "")[:10],r[1],r[2])))
def rep_in(rs):
  s=set();c=k=0
  for r in sorted(rs,key=lambda r:r[6] or ""):
    x=((r[6] or "")[:10],r[1],r[2])
    if x in s: c+=1;k+=r[3]
    s.add(x)
  return c,k
# structural reads: what an outline cache could answer
def structural(r):
  i=json.loads(r[2])
  if r[1] in("get_document_info","get_pages","get_node_children"): return True
  if r[1]=="get_node_info" and str(i.get("depth")) in("0","1"): return True
  if r[1]=="find_nodes" and not i.get("rawValues") and not (set(i.get("fields") or [])-{"parent","parentId","box","position","size","characters","component"} if isinstance(i.get("fields"),list) else set()): return True
  return False
s=[r for r in rows if structural(r)]
print("structural reads",len(s),"tokens",sum(r[3] for r in s),"seconds",round(sum(r[4] or 0 for r in s)))
c=collections.Counter(r[1] for r in s); print(c)

top=[r for r in s if r[1] in("get_pages","get_document_info") or r[8] in("PAGE","SECTION","DOCUMENT")]
# get_node_children prints the children before the node's own type in some versions: count by id shape too
print("of which on document/pages/sections",len(top),"tokens",sum(r[3] for r in top),"seconds",round(sum(r[4] or 0 for r in top)))
print("  identical repeats among them, same day:",rep_in(top))
print("root types of structural get_node_info/children:",collections.Counter((r[1],r[8]) for r in s).most_common(14))
allT=[r for r in rows if r[8] in("PAGE","SECTION","DOCUMENT") and W(r[1])]
print("any-depth reads rooted at page/section",len(allT),"tokens",sum(r[3] for r in allT))
