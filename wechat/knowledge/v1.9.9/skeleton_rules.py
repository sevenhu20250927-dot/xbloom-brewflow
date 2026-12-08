#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""xBloom 手冲骨架判读器（独立抽取版 v1.9.9 · 2026-12-08）

来源：xBloom 工作台 workbench/ai_recipe.py，**代码原样抽出、未改写判定逻辑**，
只剥离了依赖大模型、历史库与 HTTP 的部分。零第三方依赖，python 直接跑。

包含四件事：
  1. diagnose_expression(bean, target)    两轴分诊 → 允许骨架 + 闸门结论
  2. grind_window(bean, skeleton)         研磨允许区间（锚点 + 骨架偏移 + 豆况偏移）
  3. _diag_violations(draft, diag, bean)  出方案后的硬校验（骨架/段数/驻留/研磨）
  4. SKELETON_HINTS                       七套骨架的完整参数文本（给人/给模型看）

bean 字段（缺的留空即可）：
  process     处理法，如 "日晒" / "水洗" / "厌氧日晒" / "CM水洗" / "酵母水洗"
  roastLevel  AG 色值（85–95 浅度、>95 极浅、<85 浅中、<75 中烘以上）
  flavor      风味描述原文（空格或顿号分隔都行）
  ageDays     豆龄天数（≥90 视为陈豆）
  anchorGrind 本机锚点研磨（没有就不填，回落品类基准：水洗 50 / 日晒 52）
  altitude    海拔文本（可写 "1900m" / "1900-2100米"）

用法：
  python skeleton_rules.py     # 跑 18 组内置用例，看每种豆落在哪套骨架
  from skeleton_rules import diagnose_expression, grind_window, _diag_violations
"""

from __future__ import annotations

import re
import json
from pathlib import Path


# ============================ 词表与结构常量 ============================
VETO_STRONG = (
    "果酱", "果脯", "葡萄干", "红枣", "黑枣", "桂圆", "蜜饯", "枣泥", "乌梅",
    "朗姆", "红酒", "葡萄酒", "白兰地", "威士忌", "酒酿", "酒香", "酒渍", "酒桶", "酒心",
    "发酵", "厌氧", "酵母", "酱感", "酱油", "腐乳", "醋感",
    "榴莲", "菠萝蜜", "肉桂", "丁香", "八角", "烟熏", "药感", "樟脑",
)
# 软酵感词（2026-11-23 用户定：**樱桃属酵感描述**，不再是干净词——单一命中只判「发酵倾向」，
# 两个以上、或与发酵声明处理法同现，才判发酵表达）
VETO_SOFT = ("樱桃", "黑樱桃", "车厘子")
CLEAN_WORDS = (
    "茉莉", "橙花", "玫瑰", "白花", "金银花", "栀子", "洋甘菊",
    "佛手柑", "柠檬", "青柠", "柑橘", "橙子", "柚子", "葡萄柚", "香茅",
    "白桃", "水蜜桃", "杏", "青苹果", "李子", "梨",
    "红茶", "乌龙", "白茶", "绿茶", "伯爵", "大吉岭",
    "蜂蜜水", "甘蔗", "红糖水", "冰糖",
    "杏仁", "榛子", "生坚果", "夏威夷果",
)
# 处理法层面的发酵声明（2026-11-23 用户定：**双重发酵日晒属发酵感重的处理法**）
HEAVY_FERMENT_MARK = ("厌氧", "发酵", "酵母", "浸渍", "酒桶", "酒香", "co2", "二氧化碳")
# 「保留水洗结构」的发酵豆（框架「发酵系细分定位法」）：水洗 + 浸渍/CM/CO₂/静置 = 发酵风味在风味层、body 仍干净
# 2026-12-04 用户改：这类豆即使 AG≥90 也不进③，按酵感轻重在 ①/⑤ 之间二选一（重→⑤、轻/偏干净→①）
WASHED_STRUCTURE_KEEP = ("浸渍", "cm", "co2", "二氧化碳", "静置", "樱桃")
WASHED_PROCESS_ALIASES = (("maceration", "浸渍"), ("anaerobic", "厌氧"), ("ferment", "发酵"),
                          ("yeast", "酵母"), ("co₂", "co2"))

# 骨架 → 合法段数区间（框架 §2 各骨架结构）
SKELETON_SEGMENTS = {"①": (4, 4), "②": (4, 5), "③": (5, 5), "④": (4, 5), "⑤": (2, 3), "⑥": (3, 5), "⑦": (4, 4)}
# 骨架 → 研磨结构偏移（锚点/品类基准之上的粗端为正）。① 水洗 0、① 日晒 已含在品类基准里
GRIND_OFFSET = {"①": 0.0, "②": 0.0, "③": 1.5, "④": 4.0, "⑤": 1.5, "⑥": -11.0, "⑦": 6.5}
EVIDENCE_PATTERNS = json.loads(Path(__file__).with_name("evidence.json").read_text(encoding="utf-8"))



# ============================ 分诊 ============================
def _clamp(v, lo, hi, default):
    try:
        v = float(v)
    except (TypeError, ValueError):
        return default
    return max(lo, min(hi, v))


def _flavor_text(bean):
    return " ".join(str(bean.get(k) or "") for k in ("flavor", "notes"))


def _washed_process(proc):
    return "水洗" in proc or bool(re.search(EVIDENCE_PATTERNS["washed"], proc.lower()))


def _altitude_m(bean):
    """从豆卡文本里抽海拔（1900 m / 1900-2100 米 都认），抽不到返回 0。"""
    pairs = re.findall(r"(\d{3,4})\s*(?:-|–|~|至)?\s*(\d{3,4})?\s*(?:m\b|米)", _flavor_text(bean))
    vals = [int(x) for pair in pairs for x in pair if x]
    return max(vals) if vals else 0


def diagnose_expression(bean, target=""):
    """确定性分诊：表达轴（干净↔发酵）× 耐萃轴（AG 代理）→ 允许骨架 + 闸门结论。
    2026-11-23 用户改三处：① 风味词表**全文扫描**（废止「只看主调位前三个词」——烘焙商常把
    发酵重的风味写在包装末尾）；② 强酵感词（酒香族）**命中一个即判发酵表达**，樱桃归入软酵感词
    并移出干净词；③ 处理法含「发酵/厌氧/浸渍/酵母/CO₂」即视为发酵感重的处理法（如双重发酵日晒）。"""
    ft = _flavor_text(bean)
    proc = str(bean.get("process") or "").lower()
    washed = _washed_process(proc)
    if washed:
        proc += " " + " ".join(mark for term, mark in WASHED_PROCESS_ALIASES
                               if re.search(r"(?:^|[^a-z])" + term, proc))
    veto_strong = [w for w in VETO_STRONG if w in ft]
    veto_soft = [w for w in VETO_SOFT if w in ft]
    clean = [w for w in CLEAN_WORDS if w in ft]
    proc_ferment = [m for m in HEAVY_FERMENT_MARK if m in proc]
    # 处理法声明优先（2026-12-04 用户指出词表法在水洗上失效）：水洗豆的风味描述天然写满干净词
    # （茉莉/柑橘/红茶/白桃），纯词表法把「酵母水洗 / 厌氧水洗 / 双重发酵水洗 / 酒桶水洗」全判成
    # 干净表达（实测 4/4 误判 → 直接进③）。处理法是最硬的证据：只要声明了发酵工艺，风味词只能
    # 往上升级（强酵感词→发酵表达），不能降成干净。注意与 washed_keep 的区别：wash_ferment 只改
    # 表达轴、不改骨架区间；washed_keep（CM/CO₂/静置/浸渍）另有 ①/⑤ 的专属走向。
    wash_ferment = washed and (bool(proc_ferment) or any(m in proc for m in ("cm", "静置")))
    # 保留水洗结构（水洗 + 浸渍/CM/CO₂/樱桃浸渍）：发酵风味在风味层、body 仍干净 → 不进⑤
    washed_keep = washed and any(m in proc for m in WASHED_STRUCTURE_KEEP)
    # 陈豆/老豆（2026-12-04 用户定「陈豆规则写进骨架层」）：豆龄满 3 个月（≥90 天）或用户明确指定
    # 「陈豆/老豆方案」→ 骨架固定 ①（陈豆档），禁 ③④。依据：陈豆已氧化、结构松散，③④ 都是多段/长停路线，
    # 会把木质·纸板味翻上来；强度不靠骨架换，靠 1:13 过粉 + bypass 40 ml 稀释 + 闷蒸压到 2× 粉 + 驻留每段 −2 s。
    try:
        age_days = float(bean.get("ageDays"))
    except (TypeError, ValueError):
        age_days = None
    old_by_age = age_days is not None and age_days >= 90
    old_by_request = any(k in (target or "") for k in ("陈豆", "老豆"))
    old_bean = old_by_age or old_by_request

    if veto_strong or len(veto_soft) >= 2 or (veto_soft and proc_ferment):
        expr, expr_cn = "ferment", "发酵表达"
    elif wash_ferment:
        # 处理法声明发酵的水洗豆：风味词再干净也只能判到中间态（词表不能降级处理法）
        expr, expr_cn = "mid", "中间态（处理法声明发酵）"
    elif len(clean) >= 2 and not veto_soft:
        expr, expr_cn = "clean", "干净表达"
    else:
        expr, expr_cn = "mid", "中间态"
    veto_all = veto_strong + veto_soft

    try:
        ag = float(bean.get("roastLevel"))
    except (TypeError, ValueError):
        ag = None
    alt = _altitude_m(bean)
    dry_weak = any(w in ft for w in ("干香弱", "干香几无", "干香淡", "香气弱", "香气淡"))
    proc_proof = any(w in proc.lower() for w in ("washed natural", "半日晒", "慢干", "高床"))

    ev = []
    if ag is not None and ag >= 90:
        ev.append(f"AG{ag:g}≥90")
    if alt >= 1900:
        ev.append(f"海拔{alt}m")
    if dry_weak:
        ev.append("干香弱")
    if proc_proof:
        ev.append("处理标注慢干/半日晒")
    if ev:
        resist, resist_cn = "high", "高"
    elif ag is not None and ag >= 84:
        resist, resist_cn = "mid", "中"
    else:
        resist, resist_cn = "low", "低"

    # 「发酵进 body」= 进⑤的门槛（三重任一）：强酵感词 ≥2 个 / 强词 + 发酵声明处理法 /
    # 软酵感词 + 发酵声明处理法。强词只有 1 个且处理法无发酵声明 → 只算发酵表达（未到⑤，走①日晒档）。
    body_ferment = bool(len(veto_strong) >= 2
                        or (veto_strong and proc_ferment)
                        or (veto_soft and proc_ferment))

    # 2026-12-04 用户改：③五段提E 适用范围收窄。日晒系 = 日晒 / 发酵调性 / 偏日晒的强发酵蜜处理
    # （发酵表达端蜜处理；干净表达端蜜处理不在此列、仍按原 Gate2）。这类豆多段会把发酵副产物翻上来、
    # 且更常是过萃方向，禁首杯直接③，只有 AG≥95 的日晒才考虑③。
    sun_family = ("日晒" in proc) or ("蜜" in proc and expr != "clean")

    if "冰" in (target or ""):
        allowed, gate = ["⑥"], "冰饮入口（Gate 0，优先于一切豆型判断）"
    elif ag is not None and ag < 75:
        allowed, gate = ["⑦"], "AG<75 = 中烘以上档（Gate 0 硬排除）"
    elif body_ferment and not washed_keep:
        allowed, gate = ["⑤"], ("发酵进 body → Gate 0 硬排除（粗研磨长闷蒸）："
                                f"酵感词「{'、'.join(veto_all)}」"
                                + (f" + 处理法「{'、'.join(proc_ferment)}」" if proc_ferment else ""))
        if old_bean:
            gate += ("；陈豆×⑤：闷蒸停取区间下限 45 s（排气弱、不必拉长），粉水比仍走 1:13 + bypass 40 ml@92℃")
    elif washed_keep:
        # 2026-12-04 用户改：保留水洗结构的发酵豆（CM/CO₂/静置浸渍水洗/樱桃浸渍）无论表达轴判成 ferment 还是 clean，
        # 即使 AG≥90 也绝不进③，在 ①/⑤ 里按酵感轻重二选一。注意这里不复用 body_ferment（软词+发酵声明也会置真，
        # 会把「樱桃+CO₂」这类轻酵感误送⑤）——重酵感判据收紧为「强词≥2 或 强词+发酵声明」；软词/干净词一律走①。
        washed_heavy = len(veto_strong) >= 2 or (bool(veto_strong) and bool(proc_ferment))
        if washed_heavy:
            allowed, gate = ["⑤", "①"], ("保留水洗结构的发酵豆 + 酵感非常重（强酵感词≥2 或强词+发酵声明）→ ⑤ 粗研磨长闷蒸优先；"
                                          "① 备选（须写反证：结构仍偏干净/怕扰动）")
        else:
            allowed, gate = ["①"], "保留水洗结构的发酵豆 + 轻微酵感或偏干净（软词/干净词）→ ① 水洗档（降温 3–5 ℃ + 锚点细磨），不进⑤、也不因 AG≥90 进③"
    elif old_bean:
        # 2026-12-04 用户定：陈豆写进骨架层 → 固定 ①（陈豆档），禁 ③④。
        # 位置在 ⑤（重发酵）与 washed_keep 之后：发酵副产物优先于豆龄，重发酵陈豆仍先走⑤。
        why = []
        if old_by_age:
            why.append(f"豆龄 {age_days:g} 天满 3 个月")
        if old_by_request:
            why.append("用户明确指定陈豆方案")
        allowed, gate = ["①"], (f"陈豆（{'、'.join(why)}）→ ① 陈豆档，禁 ③④（多段/长驻留会把氧化后的"
                                "木质·纸板味翻上来）；4 段 30/55/55/55（1:13 · 15 g = 195 ml）+ bypass 40 ml "
                                "@92 ℃（有效≈1:15.7）、闷蒸停 15–18 s、段间驻留每段 −2 s"
                                "（水洗 10/14/10 = 34 s、日晒 10/10/8 = 28 s）、温度沿用①对应档")
    elif sun_family and ag is not None and ag < 95:
        # 2026-12-04 用户改③收窄：日晒/发酵调性/偏日晒强发酵蜜，AG<95 一律 ① 打首杯、禁③。
        # 保留 ② 作过萃方向备选（这类豆更常过萃）；真欠萃也不轻易切③——日晒系多段会把发酵副产物翻上来。
        allowed, gate = ["①", "②"], (f"日晒系（日晒/发酵调/偏日晒蜜）× AG{ag:g}<95 → ① 打首杯、禁首杯③"
                                     "（2026-12-04 用户收窄③：这类豆多段会把发酵副产物翻上来、更常是过萃方向；"
                                     "尾苦/尾杂→②；只有 AG≥95 的日晒才考虑③五段提E）")
    elif sun_family and ag is not None and ag >= 95 and expr == "clean":
        # 只有干净表达的日晒系 AG≥95 才考虑③（发酵表达日晒进③会翻发酵副产物，仍走①日晒档）
        allowed, gate = ["③", "①"], (f"日晒系（干净表达）× AG{ag:g}≥95 → 才考虑③五段提E（研磨回粗 1–2 格配平），"
                                     "① 备选须给反证")
    elif expr == "clean" and ag is not None and ag >= 90:
        allowed, gate = ["③", "①"], "干净表达（水洗）× AG≥90 耐萃高 → Gate 2（③ 优先；选 ① 须给反证）"
    elif expr == "clean" and ag is not None and ag >= 85:
        # 2026-12-04 用户改：AG 85–89 这一档更可能过萃、不是欠萃 → ① 打首杯，禁首杯直接③；
        # 尾苦/尾杂→②；只有冲 1–2 杯确认真欠萃才在下一杯切③。
        allowed, gate = ["①", "②", "③"], ("干净表达 × AG 85–89 → ① 打首杯（更可能过萃、不是欠萃，禁首杯直接③）；"
                                            "首杯尾苦/尾杂→②双高温陡降；冲 1–2 杯确认真欠萃（中低温一致偏弱/凉了不变好/无苦无涩）下一杯才切③")
    elif ag is not None and ag >= 95 and washed:
        # AG≥95 水洗（非干净表达/描述未否决发酵）：密度极高、多段安全，维持 ③ 优先
        allowed, gate = ["③", "①"], "AG≥95 水洗（非干净表达）→ 密度极高、多段安全，③ 优先；选 ① 须给反证"
        if wash_ferment:
            gate += (f"；处理法声明发酵（{'、'.join(proc_ferment)}）＝表达轴已判非干净：多段有翻副产物风险，"
                     "首杯盯酱感/涩/尾重，宁可走①")
    elif ag is not None and ag >= 90 and washed:
        # 2026-12-04 用户定：非干净表达的水洗在 AG90–94（相对好萃但仍有翻副产物风险）→ ① 主选、③ 备选
        allowed, gate = ["①", "③"], ("非干净表达的水洗 × AG90–94 → ① 主选打首杯（研磨比同类型偏低 AG 豆再细 1 格补驱动力）；"
                                      "③ 备选须写理由——这一档多段仍有翻发酵副产物风险")
        if wash_ferment:
            gate += f"；非干净的来源＝处理法声明发酵（{'、'.join(proc_ferment)}）"
    elif expr == "clean":
        allowed, gate = ["①", "③"], "干净表达 × 耐萃未达高档 → ① 打首杯，中低温一致偏弱第二杯切③"
    elif expr == "ferment":
        allowed, gate = ["①"], "发酵表达未到⑤ → ① 日晒档（粗 1 格 + 末段 −2 ℃），不进③"
    else:
        allowed, gate = ["①"], "中间态 → ① 打首杯，报薄且凉后不变好 → 直接 Gate 2"

    estimated_washed = (washed and not sun_family and bean.get("ag_estimated") is not False
                        and (allowed[0] == "③" or (
                            allowed == ["①", "③"] and not wash_ferment and ag is not None and ag >= 90)))
    if estimated_washed:
        allowed = ["①", "③"]
        gate = "水洗 AG 为估值或来源未核实，首选①四段。选择③五段请说明当杯要求或同豆品饮依据。"

    flavor_missing = not str(bean.get("flavor") or "").strip()
    if flavor_missing:
        gate += "（风味描述缺失：按处理法 + AG 默认，首杯校准，证据链须注明）"
    return {"estimated_washed": estimated_washed, "expression": expr, "expressionCn": expr_cn, "resistance": resist, "resistanceCn": resist_cn,
            "clean": clean, "vetoMain": veto_strong, "vetoAll": veto_all, "vetoSoft": veto_soft,
            "procFerment": proc_ferment, "bodyFerment": body_ferment, "washedKeep": washed_keep,
            "oldBean": old_bean,
            "resistEvidence": ev,
            "allowed": allowed, "gate": gate, "flavorMissing": flavor_missing,
            "reason": f"{expr_cn}（强酵感词 {len(veto_strong)} 个{'：' + '、'.join(veto_strong) if veto_strong else ''}"
                      f"／软酵感词 {len(veto_soft)} 个／干净词 {len(clean)} 个）× 耐萃{resist_cn}"
                      f"（{'、'.join(ev) or '无旁证'}）→ {'/'.join(allowed)}"}


def grind_window(bean, skeleton="①"):
    """允许研磨区间 [lo, hi]：锚点（无锚点用品类基准）+ 骨架结构偏移 + 豆况偏移，容差 ±2 格首杯校准。
    返回 ((lo, hi), 说明)。越界 >2 格 = 不是校准而是选错骨架/抄错表，交给硬校验打回。"""
    proc = str(bean.get("process") or "")
    anchor = bean.get("anchorGrind")
    try:
        base = float(anchor)
        note = f"锚点 {base:g}（已含本机豆况收敛，不再叠豆况偏移）"
        has_anchor = True
    except (TypeError, ValueError):
        base = 52.0 if "日晒" in proc else 50.0
        note = f"品类基准 {base:g}（{'日晒' if '日晒' in proc else '水洗'}）"
        has_anchor = False
    off = GRIND_OFFSET.get(skeleton, 0.0)
    skel_off = off
    adj = []
    try:
        ag = float(bean.get("roastLevel"))
    except (TypeError, ValueError):
        ag = None
    if not has_anchor:
        _ft = _flavor_text(bean)
        _clean_n = len([w for w in CLEAN_WORDS if w in _ft])
        _soft_n = len([w for w in VETO_SOFT if w in _ft])
        _nonclean = not (_clean_n >= 2 and _soft_n == 0)
        if ag is not None and ag >= 95:
            off -= 1
            adj.append("AG≥95 −1")
        elif ag is not None and ag < 85:
            off += 1
            adj.append("AG<85 +1")
        elif (ag is not None and 90 <= ag < 95 and _washed_process(proc)
              and skeleton == "①" and _nonclean):
            # 2026-12-04 用户定：非干净表达的水洗 AG90–94 走①时，比同类型偏低 AG 豆再细 1 格补驱动力
            off -= 1
            adj.append("AG90–94非干净表达水洗·①补细 −1")
        age = bean.get("ageDays")
        if age is not None and age <= 7:
            off += 1
            adj.append(f"豆龄{age}天 +1")
    if skel_off:
        note += f" + 骨架{skeleton}偏移{skel_off:+.1f} 格"
    center = base + off
    lo, hi = round(center) - 2, round(center) + 2
    note = f"{note}" + (f"；豆况 {'、'.join(adj)}" if adj else "")
    return (lo, hi), note


# ============================ 硬校验 ============================
def counterevidence(goal, observations, age_days, *, increase=False):
    """Return qualified (source ID, full clause) pairs from supplied human inputs."""
    candidates = []
    for source, text in [("request", goal), *observations]:
        text = str(text or "")
        if increase:
            text = re.sub(r"[^。！？!?；;\n]*[？?]", "", text)
        for sentence in re.split(r"[。！？!?；;\n]", text):
            if re.search(r"如果|假如|可能|假设|若|担心|未确认|待验证", sentence):
                continue
            for clause in re.split(r"[，,]", sentence):
                clause = clause.strip()
                kind = "request" if source == "request" else "observation"
                if re.fullmatch(EVIDENCE_PATTERNS[kind + ("_more" if increase else "")], clause) or (
                    not increase and kind == "observation" and age_days is not None and 0 <= age_days < 7
                    and re.fullmatch(EVIDENCE_PATTERNS["fresh"], clause)
                ):
                    candidates.append((source, clause))
    return candidates


def _diag_violations(draft, diag, bean, *, candidates=(), cited=()):
    """硬校验（2026-11-22）：分诊 → 骨架 → 段数 → ③ 驻留 → 研磨区间。返回违规清单，空 = 通过。"""
    out = []
    raw = str(((draft.get("diagnosis") or {}) if isinstance(draft.get("diagnosis"), dict) else {}).get("skeleton") or "").strip()
    sk = raw.translate(str.maketrans("1234567", "①②③④⑤⑥⑦")) if raw[:1].isdigit() else raw[:1]
    stages = draft.get("stages") if isinstance(draft.get("stages"), list) else []
    if not sk:
        return ["缺 diagnosis.skeleton：必须写明本次走哪套骨架（①–⑦）"]
    if sk not in diag["allowed"]:
        out.append(f"分诊只允许骨架 {'/'.join(diag['allowed'])}（{diag['gate']}），你选了 {sk}"
                   "——改用允许骨架，或在 evidenceChain 写明反证（用户点名/尾杂先现/凉了更好喝）")
    elif (diag["allowed"][0] == "③" and sk == "①") or (diag.get("estimated_washed") and sk == "③"):
        reasons = " ".join(str(x) for x in draft.get("rationale", []))
        if not any(source in cited and quote in reasons for source, quote in candidates):
            out.append("估值水洗优先①。改用③须引用本杯明确要求五段或同豆支持增加萃取的品饮原话。"
                       if diag.get("estimated_washed") else "③优先。改用①须引用本杯明确要求或同豆具体反证；仅凭首杯不能改选四段。")
    elif sk != diag["allowed"][0]:
        ev_text_ = " ".join(str(x) for x in (draft.get("evidenceChain") or [])) + " ".join(str(x) for x in (draft.get("rationale") or []))
        if not any(w in ev_text_ for w in ("反证", "用户点名", "尾杂", "涩", "凉了更好喝", "极新鲜", "扰动",
                                          "豁免", "反例", "偏弱", "欠萃", "上一杯", "历史杯")):
            out.append(f"分诊主选是 {diag['allowed'][0]}，你选了备选 {sk}——必须在 evidenceChain 写明反证"
                       "（用户点名 / 尾杂或涩先现 / 凉了更好喝 / 极新鲜怕扰动 / 上一杯判读），否则改回主选")
    if (diag["allowed"][0] == "③" or diag.get("estimated_washed")) and not stages:
        out.append("缺少实际注水段，无法核对骨架")
    if sk in SKELETON_SEGMENTS and stages:
        lo, hi = SKELETON_SEGMENTS[sk]
        if not (lo <= len(stages) <= hi):
            out.append(f"骨架 {sk} 应为 {lo}–{hi} 段，你给了 {len(stages)} 段")
    if sk == "③" and len(stages) >= 3:
        mid_pause = sum(int(_clamp(s.get("pause"), 0, 59, 0)) for s in stages[1:-1])
        if mid_pause < 40:
            out.append(f"③ 必带加长驻留 14/18/15/13（中间段合计 ≥40 s，回退档 13/15/13/12），你只有 {mid_pause} s——段数杠杆不会兑现")
    try:
        g = float(draft.get("grinderSize"))
    except (TypeError, ValueError):
        g = None
    if g is not None:
        (lo, hi), _ = grind_window(bean, sk)
        if g < lo - 2 or g > hi + 2:
            out.append(f"研磨 {g:g} 超出本豆本骨架允许区间 {lo}–{hi}（越界 {max(lo - g, g - hi):g} 格）"
                       "——按「锚点/品类基准 + 骨架偏移 + 豆况」重算，不要凭感觉抄数")
    ev_text = " ".join(str(x) for x in (draft.get("evidenceChain") or [])) + " ".join(str(x) for x in (draft.get("rationale") or []))
    if sk == "④" and not any(w in ev_text for w in ("③", "跑满", "仍空", "仍弱")):
        out.append("④ 须有 ③ 跑满仍空的瓶颈证据（Gate 2 的 A 条件），evidenceChain 里没写")
    if sk == "②" and not any(w in ev_text for w in ("叠加", "换骨架", "尾杂", "尾苦", "复现")):
        out.append("换 ② 须写明触发理由（尾杂/尾苦复现，或与 ③ 叠加）")
    return out


# ============================ 七套骨架参数（提示词原文）============================
SKELETON_HINTS = (
    "## v1.9.9 · 水洗豆先看 AG 来源\n\n普通水洗热饮：豆卡有袋标或实测 AG 时，按已有 AG 档位和风味描述选型。AG 为估值或来源未核实时，若原本会因 AG 与风味首选③五段，改为首选①水洗四段。普通水洗估值 AG≥90 时，若原规则给①四段主选与③五段备选，仍首选四段。袋标写着青柠、白茶，或没有标注风味，都不能单独支持改选五段。估值不能证明豆子耐萃。\n\n③仍是备选：当杯明确要求五段，或同豆品饮记录支持增加萃取时，可说明依据后使用。冰饮、陈豆、重发酵及浸渍水洗等专用分支照原规则处理。\n\n"
    "## v1.9.8 · 五段优先时怎样改选四段\n\n先按七套骨架原有的处理法、风味、AG、目标与豆龄规则分诊。若主选为③、备选为①，首杯可以直接走③五段。首杯、缺少历史、想轻盈或泛称「怕扰动」都不能单独支持改选。\n\n走①四段时，配方理由要引用本杯点名四段的要求，或引用这支豆已记录的具体反证，例如「尾涩先出现」「凉了更好喝」。极新鲜的豆子还要有这支豆对扰动敏感的记录。烘焙日只证明豆龄。风险预测、别的豆子的记录、模型写的旧配方和经验库里的举例均不能充当本杯的反证。\n\n拟方时列出本杯可核对的反证及来源。改选①须在理由中逐字引用其中一条，同时引用对应来源。找不到支持材料时走③；已有四段草案须重新拟方。总水量、研磨转速与其他骨架沿用原来的约定。\n"
    "【骨架选择 = 第一优先决策，先于研磨/温度等一切微调】"
    "第一步先按豆型+诉求从下表选段量骨架，第二步才在骨架上套用锚点研磨与温度档；"
    "**骨架没有默认主力——七套平权，哪套与这支豆的信息（处理法/烘焙度/豆龄/历史杯判读/豆子克价）最贴切就优先选哪套**；"
    "换骨架（尤其非字面最贴近的骨架）必须在 rationale 里写明选型理由，禁止单一骨架走天下。可选骨架：\n"
    "① 通用稳定型（含日晒档）：水洗/高海拔硬豆用 4 段 45/65/65/65（或 3 段 45/105/90、"
    "50/100/90）恒温或缓降；**日晒/发酵调切日晒档：同 4 段 45/65/65/65 @ 93/92/92/90、240 ml 1:16"
    "（2026-11-22 改：旧「3 段 45/90/90 @ 91/88/85、1:15」在本机 0 杯实盘，降为定向变体、用则标「未实测·首杯校准」）；"
    "两档温度阶梯相同，**差异只剩研磨（日晒比同 AG 水洗粗 1~2 格：果胶黏、细粉多）与驻留**，别再按「大水三段 = 细研磨 + 极短驻留」那套走；"
    "**陈豆档（2026-12-04 用户定：陈豆规则进骨架层）**：陈豆/老豆（豆龄 ≥90 天，或用户明确指定「陈豆/老豆方案」）**骨架固定 ①、禁 ③④**——陈豆已氧化、结构松散，③④ 的多段与长驻留会把木质/纸板味泡出来；"
    "强度不靠换骨架，走「1:13 过粉（15 g → 195 ml）+ bypass 40 ml @92℃（主配方顶层 bypassMl/bypassTempC，有效≈1:15.7）」+ 4 段 30/55/55/55 + 闷蒸停 15–18 s + 段间驻留每段 −2 s（水洗 10/14/10 = 34 s、日晒 10/10/8 = 28 s），温度沿用①对应档不动；"
    "陈豆同时是重发酵豆（发酵进 body）时仍由 ⑤ 优先，⑤ 内闷蒸取 3× 粉、45 s 下限、粉水比同样 1:13+bypass；用户点冰饮时由 ⑥ 优先，1:13/bypass 40 不套用；"
    "**驻留（2026-11-22 定，本机 31 支配方 + 官方 37 支重算）：①水洗档 12/16/12 = 40 s；①日晒档 12/12/10 = 34 s；② 与①水洗逐位相同 12/16/12 = 40 s；④ 12/12/10 = 34 s；③ 14/18/15/13 = 60 s（2026-11-23 定档，回退档 13/15/13/12 = 53 s）；末段收尾 pours[3].pausing 一律 0**——"
    "**AG≥88 浅烘适配档（2026-11-24 用户定档）：水洗 13/18/14 = 45 s、日晒 14/14/12 = 40 s、蜜处理按表达折中（偏水洗 13/17/14 = 44 s / 偏日晒 14/14/12 = 40 s / 模糊 13/16/13 = 42 s）；AG<88 用基线。定性是「浅烘密度适配」不是提E手段（①④不加驻留、③唯一时间杠杆的纪律不变）；体质型轻盈（凉了更好喝/酸亮型）豁免不套本档；温度路线不动，尾韵杂/涩加重则回退基线；未实盘，首杯 rationale 标「浅烘适配档首杯·待实盘校准」。AG≥90 极浅豆研磨到下限仍欠萃且杂 → 停止下探直接③**——"
    "4 段注水只有 3 组段间驻留，第 4 个是不可观测的收尾静置（官方多填 5 s，本机不引入，否则凭空多 5 s 浸泡、污染归因）。"
    "水洗段2 16 比日晒 12 长 = 等粉床排空再上第三段、用接触时间换甜；日晒增量必须放段2 不放段3（累计溶出量越往后越高，同样 2 s 对尾段杂味贡献更大），日晒后段短是防发酵副产物浸出（涩/酱感）。"
    "**② 与①水洗逐位相同是换骨架纪律、不是温度配平的结果**：两档结构完全相同、唯一设计差异是温度曲线，驻留再差几秒就等于一次动两个变量，尾苦消失后无法归因。④ 比①水洗短 6 s 是因为段量 70 大水 + 全段 95 ℃ 双指向短停。水洗 40 s 是新基线，旧水洗杯（12/8/8 = 28 s）不可直接单变量对照，首杯 rationale 须标「驻留口径变更」。\n"
    "驻留旋钮一次只动一个：水洗薄/甜还差→段2 +2（16→18，先判是否体质型）；水洗涩/尾苦→段3 12→10；日晒薄/甜不足→段3 10→12、段2 不动（动段2 会带回酱感），仍不足再研磨回细半步；日晒杂/涩→段2、段3 各 −2；"
    "**日晒系③收窄（2026-12-04 用户定，取代旧「日晒不是③的墙」）**：日晒 / 发酵调性 / 偏日晒的强发酵蜜处理，AG<95 一律 ① 打首杯、禁③（这类豆多段会把发酵副产物翻上来、更常是过萃方向；尾苦/尾杂→②）；只有 AG≥95 且干净表达的日晒才考虑③（研磨回粗 1–2 格配平）。发酵表达型日晒即使 AG≥95 也不进③、仍留①日晒档或走⑤；偏水洗端的干净表达蜜处理不受此限，维持原 Gate 2 待遇；**日晒档 4 段系（93/92/92/末段）末段定 −3 ℃=90，禁 −4/−5 追压杂（88 甜不扎实、89 三杯三种结果）——要更深的尾降换②；3 段变体（45/90/90 @ 91/88/85、1:15）属另一族，按自身阶梯走、不套本条，且只在「发酵感在主调位未到⑤ / 要 1:15 浓口径 / 要更短时长」时用**；**①水洗档首杯报薄先分诊**：凉了变好=体质型轻盈（不追萃取、禁磨细/加粉，改浓度轴或认上限）；中低温一致或更差=真欠萃→切③；「甜还差」属萃取率轴，加粉无效；\n"
    "② 双高温陡降尾段：45/65/65/65 @ 93/93/88/88（**驻留与①水洗逐位相同 12/16/12 = 40 s**——换骨架只换温度、不动驻留，末段收尾 0；5 段变体 12/14/14/12；蜜处理等偏深档整体降 3 ℃）——浅~浅中烘的"
    "水洗/蜜处理/日晒均适用（不按处理法卡死），按场景触发（2026-11-22 具体化）：**①末段已降到主段 −4 ℃ 仍尾苦/余韵浑、且连续两杯复现 → 直接换②结构，停止在①里降末段**（88 甜感掉=①天花板）；末段杂或想拉层次也可换用，"
    "一次跳降 -5 ℃ 护尾代替 92→89 缓降；中烘及更深走⑦；\n"
    "③ 五段提 E：总水不变，分法二选一——中段拆一为二（闷蒸量不动），或等量分段 50/50/50/50/40"
    "（15 g/240 口径，源自 48 East Licho 水洗、Omni 原生验证）；**停留 14/18/15/13 加长型（总驻留 60 s，2026-11-23 定档；回退档 13/15/13/12 = 53 s，"
    "官方五段域 53–95 s），五段总冲煮时长必须明显长于同豆四段（+20 s 以上）——停留压缩会抵消段数杠杆（#26 复盘实证）**。**③首杯验收线：总时长未达同豆四段 +20 s = 参数未兑现、不计骨架账（先补驻留）；兑现后仍弱→切④（溶出上限），不在③同池反复**。"
    "触发三档（2026-11-22 放宽，满足任一即入③，"
    "**禁止以「证据不足」推回①**）：(a) **实测 AG ≥95 且普通水洗 → 直接优先③**，不等任何历史证据——实际冲煮没有"
    "那么多杯去试错；(b) **实测 AG 90–94 且水洗、干净表达 → 默认③**（2026-11-22 去掉克价门槛——实盘 AG86–98 水洗 ×① 五杯"
    "全线偏弱/薄、甜感不足，AG 即密度代理，多数豆只买一次量无收敛空间）；(b2) **AG 85–89 且水洗 → ①打首杯，"
    "事后触发降门槛**：首杯只要「中低温一致偏弱或干香弱」第二杯即切③（不必等严重欠萃）；"
    "**反例豁免（两类不切③）**：首杯尾杂/涩先出现（过萃方向，AG78 古兹曼型）→ 不切③；凉了更好喝、酸亮轻盈"
    "体质（AG86 复核型）→ 先研磨半步，甜感仍不足再③；"
    "(c) 研磨已在锚点边缘——历史杯判读过「再细会带出杂/涩」「已到本机细研磨边缘」等字样即算，"
    "**单杯判读就够**；(d) 同豆多杯细磨仍欠萃；(e) **事后触发（两级分流，AGENT.md「反馈分流总则」）**——"
    "上一杯反馈**轻微不足、基本满意 → 留在原骨架内按框架旋钮微调，禁止换骨架**；"
    "反馈**严重欠萃**（明显不满，真欠萃判据：中低温一致偏弱/凉了不变好/无苦无涩，非体质型轻盈）→ 本杯**主动切③**，"
    "evidenceChain 必须引用上一杯判读；已是③仍严重欠萃 → 切④高温提 E。"
    "**③铁律：必带加长驻留 14/18/15/13 + 研磨按锚点回粗 1–2 格配平（§4.11），否则段数杠杆不兑现（#26 实证）**。"
    "命中(a) → 骨架默认选③；命中(b) → 默认选③；要改选①必须在 rationale 给出明确反证（如用户点名①、"
    "极新鲜怕扰动、尾杂/涩先现的反例豁免）；\n"
    "【②与③正交可叠加】两者的 5 段形状相同但主变量不同：②身份在温度跳降（5 段只是附带形状），"
    "③身份在段数提 EY（温度沿用原路线）——AG ≥90 水洗且尾杂风险高时，可 ③ 等量段量 × ② 的 "
    "93/93/88/88/85 温路线叠加使用；选谁看要治什么病：怕尾杂→②，怕萃不透→③，两个都怕→叠加；\n"
    "④ 高温提 E（豆质门槛）：**克价高的顶级豆**（豆卡 pricePerGram 明显高、藏豆前列，或用户明示「这支贵」）"
    "**或难萃豆**（高密度硬豆——**AG≥90 水洗不算④的入口、那是③的入口**；④须 Gate 2 的 A+B 双条件同时成立）可选——**处理法不限**（官方 95 ℃+ 恒温 17 支中"
    "水洗 8+ 支为最大头，含翡翠红标冷发酵水洗；高温提 E 是豆质门槛不是处理法门槛）；"
    "4 段 40/70/65/65 @ 95/95/94/94 恒温微降（或五段小段），"
    "研磨比锚点**回粗 3~5 格**（温度当主杠杆、粗研磨兜过萃）、1:16。普通价位且好萃的豆禁用。"
    "停留 **12/12/10 = 34 s**（官方 11 支 95 ℃ 恒定四段域 27–41 s 中位 36，**高温配短停不拉长**——拉长驻留属③的时间杠杆，混用会偷换骨架归属、且高温+长停双提苦感风险）；"
    "**③④分池（2026-11-22 重写：AG 只判断要不要离开①，不区分③④）**：进④必须 A、B 同时成立——"
    "A 瓶颈证据=③五段跑满（时长+20 s、驻留 14/18/15/13、回粗配平）仍空/弱/香不开**且杯干净无杂**；"
    "B 豆质能扛 95 ℃=克价高或官方同款高温实证+成熟度均匀无发酵缺陷+豆龄>7 天；缺一→③（③不放大杂，是安全侧）。"
    "④唯一不等③的入口：顶级豆+豆质均匀+AG≥95+用户明示要试温度路线，且须写明放弃③验证的代价。"
    "回退：③时长未达 +20 s=参数未兑现、不进④；③跑满仍弱但尾拖/持留高/有杂=仍是梯度或堵、不进④；④苦退涩出=立即回①②中温细磨。"
    "③④同时适用只有三种：S1 递进（③跑满仍空且杯干净→第二杯换④，不同杯叠加）、S2 叠加（AG≥95+顶级豆+有 95 ℃ 实证+用户明确要试→③等量五段×95 ℃恒温，风险双叠、首杯盯苦涩）、S3 目标分叉（要 clarity 走③、要甜厚走④，二选一，禁「半个③半个④」）。"
    "硬约束：一杯只换一个杠杆，S2 是唯一例外。"
    "官方研磨先验（同量纲直读）：52–58、55 起调。"
    "**首杯验收=苦涩终点+尾段流速（95 ℃ 回粗 3~5 格，苦先来即过界）**；判读=苦退涩出→立即放弃回①/②中温细磨路线（错在路线不在档位）、杂→末段 -2 ℃、薄→磨回细 1~2 格。"
    "未实测，首杯必盯苦涩终点；\n"
    "【风味表达分诊（③ 准入第二入口，2026-11-22 定 / 2026-11-23 改词表）】两轴：表达轴（干净↔发酵重，**处理法声明 + 风味描述合读，处理法优先**，管杂味风险、决定能不能多段/高温）；**第 0 步先读处理法（2026-12-04 用户定，先于词表）**：处理法含 厌氧/发酵/酵母/浸渍/酒桶/CO₂/CM/静置 任一 → 表达轴最高判「中间态」，风味词只能升级不能降成干净（水洗豆描述天然全干净词，酵母/厌氧/双重发酵/酒桶水洗实测 4/4 被误判干净并进③）× 耐萃轴（AG 为代理，管欠萃风险、决定要不要离开①）。③ 准入=耐萃高 × 干净；**但日晒系（日晒/发酵调性/偏日晒的强发酵蜜处理）2026-12-04 用户收窄：AG<95 一律①禁③，只有 AG≥95 且干净表达的日晒才考虑③**（发酵表达日晒即使 AG≥95 也不进③）；偏水洗端干净表达蜜处理不受此限。三步：① 扫酵感词（**全文扫描，不设主调位**——烘焙商常把发酵重的风味写在包装末尾，只取前三个词会整条漏掉）：强酵感词=果酱/果脯/葡萄干/红枣/桂圆/蜜饯、朗姆/红酒/葡萄酒/酒酿/酒香/酒渍/酒桶、发酵/厌氧/酵母/酱感、榴莲/菠萝蜜、肉桂/丁香/八角/烟熏——**命中一个即判发酵表达**，不进③；软酵感词=**樱桃/黑樱桃**（不算干净词），单个只判「发酵倾向」，两个以上或与发酵声明处理法同现才判发酵表达；② 数干净词（≥2，位置不限）——茉莉/橙花/玫瑰、佛手柑/柠檬/青柠、白桃/杏、红茶/乌龙/白茶、蜂蜜水/甘蔗/红糖水、杏仁（注意「蜂蜜水」是干净词、「蜜饯/枣泥」是酵感词）；③ 判耐萃（任一）——AG≥90 / 海拔≥1900 m / 极浅烘豆表无油 / 干香几无 / 标注 washed natural、半日晒、慢干高床、短于 24 h 厌氧。分流（**2026-12-04 用户改 AG 分档 + 日晒系收窄**）：**日晒/发酵调/偏日晒强发酵蜜 → AG<95 ① 禁③，只有 AG≥95 且干净表达的日晒才①/③**；水洗干净+耐萃 → **AG≥90 才进 Gate 2 拿③**；**非干净表达的水洗（中间态 / 发酵表达未到⑤）AG90–94 → ① 主选打首杯、研磨比同类型偏低 AG 豆再细 1 格补驱动力，③ 备选须写理由；AG≥95 才 ③ 优先（2026-12-04 用户定）**；**AG 85–89 首杯一律 ①（水洗①水洗档/日晒①日晒档），禁首杯直接③**——这一档更可能过萃不是欠萃，首杯尾苦/尾杂→②，只有冲 1–2 杯确认真欠萃（中低温一致偏弱/凉了不变好/无苦无涩）下一杯才切③；干净但不耐萃（AG<85）→①对应档首杯，中低温一致偏弱第二杯切③；中间态（0–1 干净词）+耐萃→①首杯，报薄且凉后不变好→直接 Gate 2；发酵进 body→⑤、尚干净的走①日晒档+粗 1 格+末段 −2 ℃、不进③。**发酵进 body 判⑤的门槛（任一）**：强酵感词 ≥2 个 / 强酵感词 + 发酵声明处理法（**双重发酵日晒、厌氧日晒、厌氧蜜、酵母处理、酒香浸渍均属发酵感重的处理法**）/ 软酵感词 + 发酵声明处理法；强酵感词只有 1 个且处理法无发酵声明 → 只算发酵表达（①日晒档，不进⑤）。**【保留水洗结构的发酵豆（CM/CO₂/静置浸渍水洗）· 2026-12-04 用户改】这类豆即使 AG≥90 也绝不进③**（发酵在风味层、body 仍干净，③ 多段会把发酵副产物翻上来）——按酵感轻重在 ①/⑤ 二选一：**酵感非常重（强酵感词≥2，或强词+发酵声明处理法）→ ⑤ 粗研磨长闷蒸；轻微酵感（樱桃等软词）或偏干净（花果茶干净词）→ ① 水洗档（降温 3–5 ℃ + 锚点细磨）**——注意软词+发酵声明（如樱桃+CO₂）算轻酵感、走①，不进⑤。③ 的 AG 硬档、Gate 2 分流对这类豆一律不适用。**出方案必须在 rationale 写明分诊结论**（干净表达 / 中间态 / 发酵表达 + 依据词，如「茉莉·佛手柑·红茶=干净表达；AG92=耐萃」），靠分诊进 ③ 的还要写耐萃证据；口味描述缺失时写「风味缺失、按处理法默认、首杯校准」。冲突：描述与处理法标注打架时**描述优先定骨架**，标注只加末段 −1 ℃ 兜底，出杂立即按发酵表达回退；风味描述为空不许猜，按处理法默认并在证据链注明「风味缺失、首杯校准」。"
    "⑤ 粗研磨长闷蒸（发酵系专用）：**发酵进 body 的重发酵豆专用**（厌氧日晒/厌氧蜜/酵母处理/酒香浸渍）——"
    "研磨比锚点回粗 1~2 格、闷蒸量 3~4× 粉量（45–60 ml）、闷蒸停留 45–60 s（冒泡可 80 s）、"
    "段数砍 2~3 段大水、主段 90–91 ℃ 兜苦；**首杯验收=杂味是否收敛+body 是否抬起（杂不收敛先判豆况，非配方）**；判读=薄→闷蒸+10~15 s 或磨细半步、杂→主段 -1 ℃。"
    "**边界（2026-12-04 用户改，取代旧「保留水洗结构的发酵豆不进⑤」）：CM/CO₂/静置浸渍水洗、樱桃浸渍厌氧水洗等"
    "保留水洗结构的发酵豆，按酵感轻重在 ①/⑤ 二选一——酵感非常重（强酵感词≥2 或强词+发酵声明处理法）→ ⑤；"
    "轻微酵感（樱桃等软词）或偏干净（花果茶干净词）→ ① 水洗档（降温 3–5 ℃ + 锚点细磨 + 可选稀释 1:16~1:17，"
    "研磨 50–55 起调，低温阶梯 92→88 型）**；\n"
    "⑥ 冰冲骨架（用户点冰饮时）：**浓萃+稀释结构**——冰计入总水、冰放壶中、热水直冲，15 g + 150 ml 热水 + "
    "70 g 冰（热水口径约 1:10，官方 1:12 同构）；主形态 3 段等量 50×3 @ 91–92 ℃，进阶官方形 5 段小段 36×5"
    "（首段 71 ℃ 预浸停 40 s + 90 ℃ 恒温主段）；**研磨较锚点偏细 8~15 格**（官方同量纲冰冲 45 vs 热冲线 "
    "58–65、48 East 38–45 双源印证，原「偏细 2–3 格」作废）；可选冷水 bypass 20 ℃ 写主配方顶层"
    "（官方 75 ml，冰量相应减）；**首杯验收=稀释后杯内实际浓度（冰计入总水）**；判读=淡→冰减 10–20 g 或 bypass +10 ml、杂/苦→主段 -1 ℃ 或热水口径放宽 1:12、"
    "薄→磨细 1–2 格或热水口径收 1:10；\n"
    "⑦ 中烘以上降温粗磨型：**中烘~深烘豆专用**（**AG < 75**——低于 75 才算中烘档，75–85 浅中烘仍归①②管；"
    "烘焙度中烘及更深、拼配/商业豆）——"
    "4 段均衡 40/70/65/65（或 45/90/60），温度阶梯烘越深越低（中烘 90/88/85 起步，深烘再整体 -5 ℃）；"
    "研磨用**中烘独立锚点域**（比浅烘锚点粗 5~8 格起调，首杯校准）；官方研磨先验（同量纲直读）："
    "中烘拼配 60–65、深烘 55、中深 60；想浓走 1:13–1:14 + 限溶剂 bypass，"
    "不靠加温提强度。**首杯验收=苦味是否随温度阶梯下降（持平=不是烘焙苦、选错骨架）**；判读=苦→末段再 -1~-2 ℃ 或粗 1~2 格、薄→1:14 或细 1~2 格、尖酸→+1 ℃。未实测；\n"
    "【骨架 × 研磨 × 停留必须配套（用户 2026-11-19 定，48 East 九套 Omni 配方实证）】换骨架时研磨和停留必须跟着骨架改，禁止只换段量不动研磨：\n"
    "· 研磨跟段量走：段量越大水流越快→磨越细补接触时间；段数越多→磨越粗防过萃。"
    "四段小水（①水洗档/②）用锚点档；**①日晒档不是「大水补细」——两档同为 4 段结构，按豆侧比同 AG 水洗粗 1~2 格（2026-11-22：旧「日晒按大水三段补细」那套已随 3 段结构一并作废，别再照旧条走）**；"
    "切③五段等量→比锚点档**粗 1~2 格**起步；④回粗 3~5 格；⑤回粗 1~2 格；⑥冰冲偏细 8~15 格（官方 45 双源印证）；"
    "⑦中烘豆不套浅烘锚点，中烘独立域粗 5~8 格起调。幅度首杯校准；\n"
    "· 停留跟节奏走：**①水洗档/② 12/16/12 = 40 s、①日晒档 12/12/10 = 34 s、④ 12/12/10 = 34 s、③ 14/18/15/13 = 60 s（定值与依据见①段「驻留」条，本块只点名、禁止在此另立第二个数值）；AG≥88 浅烘走适配档（水洗 13/18/14 / 日晒 14/14/12 / 蜜处理按表达 44/40/42，见①段「驻留」条）**；"
    "**③五段提E 用 14/18/15/13 加长型（总驻留 60 s，2026-11-23 定档；回退档 13/15/13/12 = 53 s）——五段总冲煮时长必须明显长于同豆四段（+20 s 以上），"
    "停留压缩会把段数杠杆的收益抵消（#26 复盘实证）；官方五段实证域 53–95 s（浅烘豆袋五段中位 53、"
    "1:17 五段 95），浅烘线可整体上探，仅中深烘五段才压到 31–33 s**；"
    "大水三段变体（仅在「发酵感在主调位未到⑤ / 要 1:15 浓口径 / 要更短时长」时启用）仍 5–10 s 极短；"
    "⑥冰冲闷蒸后 **20–30 s**（冰吸热润湿要给足）、中段 10–15 s（官方 40 s 长停可作对照选项）；"
    "⑤闷蒸后 **45–60 s**（预萃取前置，整条停留带独一档）；\n"
    "· 闷蒸停留看粉床厚度不看固定带：常规 15 g 用 7–15 s；**dose ≥18 g 闷蒸后 25–31 s**（48 East 20 g 版实测 31 s）；老豆 1:13 过粉按 15–18 s；\n"
    "【蜜处理定位法】蜜处理一般不标注程度（白/红/黑蜜），不看标签、直接从风味描述判断贴近水洗还是日晒："
    "干净/酸质明亮/柑橘花香茶感/发酵感弱→当水洗（①水洗档或②，研磨取水洗锚点最多粗半步~1 格）；"
    "浆果热带果/果脯酒香/发酵感明显/body 厚→当日晒（①日晒档温阶梯，研磨取水洗锚点粗 1~2 格）；"
    "中间态（蜜香焦糖均衡）→①水洗档+末段 -1~-3 ℃；**偏水洗端干净表达蜜处理 AG≥90 直接进 Gate 2 拿③资格、不必先证明研磨收益递减**（旧口径顺序反了）；**偏日晒的强发酵蜜处理按日晒系收窄：AG<95 禁③、只有 AG≥95 且干净表达才①/③（2026-12-04 用户定）**；中间态才用「收益递减→转③」；**细磨后出现轻微杂感或 structure ≤3.5 = 研磨收益递减实证 → 转③、不再调细**；\n"
    "【陈豆方案触发条件（2026-11-30 用户定）】陈豆/老豆 = 豆龄满 3 个月（≥90 天）。只有两种情形才执行 1:13 过粉 + bypass 40 ml @92℃（顶层 bypassMl/bypassTempC）：①豆龄满 90 天；②用户诉求明确写「陈豆方案/老豆方案」。**触发后骨架固定走 ① 陈豆档（禁 ③④；4 段 30/55/55/55、闷蒸 15–18 s、段间驻留每段 −2 s，参数见①段「陈豆档」条）**。豆龄 2–3 个月且用户未明确指定时，即便偏浓也不得自动套用 bypass 1:13，走常规方案（粉水比 1:16 基准，求浓下探 1:15+bypass 10 ml 属浓度轴另一回事，别混）。不可仅凭「豆龄偏大/香气衰减」判定陈豆；\n"
    "【新鲜豆开关（豆龄 <7 天）】在所选骨架与排气链既有动作（全段流速 3.0、闷蒸 12→15 s、起始档回粗 1 格）之上再加两刀："
    "①全段温度各 −1 ℃（整条温路线平移，如 93/93/88/88→92/92/87/87，副作用最小的保守动作，不加码到 -2 以上）；"
    "②中段驻留 +5~12 s（**幅度按豆龄分档：1–3 天 +10~12 s、4–5 天 +7~8 s、6–7 天 +5~6 s**，第二段后优先延长，"
    "给排空与 CO2 逃逸留时间；动了驻留冲完必须逐段核流速）。"
    "开关动作写进 rationale，首杯只开开关、其余不动；\n"
    "【单杯触发 / 两杯定锚（2026-11-22 定）】触发（切③/换②/判研磨收益递减）可用单杯判读；但把参数写成「定档/甜点/锚点」必须同豆单变量连续两杯一致，单杯只写「本杯成立、待复现」——89 ℃ 三杯三种结果是反例。\n总水 = 粉量×粉水比。研磨档位一律以萃取框架锚点表为准，不要沿用任何外部来源的研磨数字"
    "（**唯一例外：官方豆袋 37 支与本机同量纲同标定，其研磨数字可直读**——仅限④⑥⑦及 CM 细分等"
    "我们尚无锚点的新骨架起步用，浅烘线仍以锚点表为准；官方商业豆线整体比实测甜点粗 5–10 格，照抄会淡）"
)



# ============================ 对外别名 ============================
# 原名带下划线是工作台内部风格，外部调用用这个更顺
check_violations = _diag_violations


# ============================ 内置用例 ============================
if __name__ == "__main__":
    CASES = [
        ("冰冲", dict(process="水洗", roastLevel=92, flavor="茉莉 红茶"), "冰饮"),
        ("AG72 中烘", dict(process="日晒", roastLevel=72, flavor="焦糖 坚果")),
        ("厌氧日晒·重酵", dict(process="厌氧日晒", roastLevel=88, flavor="朗姆 酒香 葡萄干 果酱")),
        ("CM水洗·重酵", dict(process="CM水洗", roastLevel=92, flavor="酒香 发酵 果脯")),
        ("CM水洗·轻酵", dict(process="CM水洗", roastLevel=92, flavor="樱桃 茉莉 红茶")),
        ("酵母水洗·写满干净词", dict(process="酵母水洗", roastLevel=92, flavor="茉莉 柑橘 红茶")),
        ("厌氧水洗 AG96", dict(process="厌氧水洗", roastLevel=96, flavor="茉莉 柑橘 红茶")),
        ("普通水洗 AG92 干净", dict(process="水洗", roastLevel=92, flavor="茉莉 佛手柑 红茶")),
        ("普通水洗 AG86 干净", dict(process="水洗", roastLevel=86, flavor="茉莉 佛手柑 红茶")),
        ("普通水洗 AG92 中间态", dict(process="水洗", roastLevel=92, flavor="坚果 可可")),
        ("日晒 AG88 干净", dict(process="日晒", roastLevel=88, flavor="白桃 红茶 茉莉")),
        ("日晒 AG96 干净", dict(process="日晒", roastLevel=96, flavor="白桃 红茶 茉莉")),
        ("日晒 AG92 发酵", dict(process="日晒", roastLevel=92, flavor="果酱 朗姆")),
        ("陈豆·水洗 AG92", dict(process="水洗", roastLevel=92, ageDays=120, flavor="茉莉 佛手柑 红茶")),
        ("陈豆·AG98 水洗", dict(process="水洗", roastLevel=98, ageDays=120, flavor="茉莉 佛手柑 红茶")),
        ("陈豆·CM重酵", dict(process="CM水洗", roastLevel=92, ageDays=120, flavor="酒香 发酵 果脯")),
        ("陈豆·冰冲", dict(process="水洗", roastLevel=92, ageDays=120, flavor="茉莉 红茶"), "冰饮"),
        ("诉求指定陈豆(豆龄45)", dict(process="水洗", roastLevel=92, ageDays=45, flavor="茉莉 红茶"), "陈豆方案"),
    ]
    print("=" * 80)
    for name, bean, *rest in CASES:
        tgt = rest[0] if rest else ""
        d = diagnose_expression(bean, tgt)
        g = ["-".join(str(x) for x in grind_window(bean, s)[0]) for s in d["allowed"]]
        print(f"{name:20s} {d['expressionCn']:14s} 耐萃{d['resistanceCn']} → {'/'.join(d['allowed']):8s} 研磨 {'/'.join(g)}")
    print("=" * 80)
    demo = dict(process="水洗", roastLevel=92, flavor="茉莉 佛手柑 红茶")
    d = diagnose_expression(demo, "")
    print("单个例子的完整输出（普通水洗 AG92 干净）：")
    print("  reason:", d["reason"])
    print("  gate  :", d["gate"])
    print("  ②研磨 :", grind_window(demo, "②"))
