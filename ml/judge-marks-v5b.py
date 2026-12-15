import json
paths={
 ("v4b",20261205):"F:/dbs-ml-d/m10b/metrics-lgbm-v4b-20261205-lap3.json",
 ("v5",20261205):"F:/dbs-ml-d/m10c/metrics-lgbm-v5-20261205-lap3.json",
}
for s in (20261206,20261207):
    paths[("v4b",s)]=f"F:/dbs-ml-d/m10b/metrics-lgbm-v4b-20261205-s{s}-lap3.json"
    paths[("v5",s)]=f"F:/dbs-ml-d/m10c/metrics-lgbm-v5-20261205-s{s}-lap3.json"
R={k:json.load(open(p,encoding="utf-8")) for k,p in paths.items()}
def g(d,bset):
    b=d["results"][bset]; a=b["t24"]["oneScore"]
    sc=a["perScenarioRecall"]
    t0=b["t0"]["oneScore"]; t168=b["t168"]["afterMark168"]
    return dict(hn=a["hardNegativesFlagged"].get("HN_FAMILY_LOOP"),rec=a["recall"],prec=a["precision"],f24=a["flagsPer1000"],f0=t0["flagsPer1000"],f168=t168["flagsPer1000"],
                minsc=min(list(sc.values())+list(t0.get("perScenarioRecall",{}).values())),gates=b["gates"],T=d["thresholds"]["24"],ceil=d["hardNegativeLoopCeiling"])
allok=True
for s in (20261205,20261206,20261207):
    print("== seed",s,"T v4b %.6f v5 %.6f"%(R[("v4b",s)]["thresholds"]["24"],R[("v5",s)]["thresholds"]["24"]))
    ok=[]
    for b in ("validation","otherSeed"):
        a=g(R[("v4b",s)],b); c=g(R[("v5",s)],b)
        print(" ",b,"v4b HN",a["hn"],"rec %.4f prec %.4f f24 %.2f f168 %.2f minScen %.4f"%(a["rec"],a["prec"],a["f24"],a["f168"],a["minsc"]),a["gates"])
        print(" ",b,"v5  HN",c["hn"],"rec %.4f prec %.4f f24 %.2f f168 %.2f minScen %.4f"%(c["rec"],c["prec"],c["f24"],c["f168"],c["minsc"]),c["gates"])
        if b=="otherSeed":
            ok.append(("1 HN<",c["hn"]<a["hn"])); ok.append(("2 rec>=.995 & prec>=v4b-.005",c["rec"]>=0.995 and c["prec"]>=a["prec"]-0.005))
        else:
            ok.append(("3 val HN<=ceil & rec",c["hn"]<=c["ceil"] and c["rec"]>=0.995))
        ok.append((f"4 {b} flags<=20 & scen>=.99",max(c["f0"],c["f24"],c["f168"])<=20 and c["minsc"]>=0.99))
        ok.append((f"5 {b} G0,G168",c["gates"]["G0"] and c["gates"]["G168"]))
    print("  conditions:",ok); allok&=all(v for _,v in ok)
print("ALL SEEDS PASS:",allok)
import statistics as st
for m in ("v4b","v5"):
    hs=[g(R[(m,s)],"otherSeed")["hn"] for s in (20261205,20261206,20261207)]
    print(m,"otherSeed HN per seed",hs,"mean %.1f"%st.mean(hs),"range",min(hs),max(hs))
