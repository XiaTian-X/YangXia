"""从已审的发布物重建两端共用的无脚本图形数据。默认只核对，更新时显式加 --write。"""
import argparse
import hashlib
import json
import math
import re
from pathlib import Path
import subprocess
import xml.etree.ElementTree as ET


ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / "apps/android/app/src/main/resources/recovery-figures.json"
# 原图整体变更后须重新看图核对方向、支撑点、视角及帧结构，不能靠动作名猜图。
SHEETS = {
    "st-home-a": ("6e001fa47c22d6bef1ca13eaf861c547399e043fb504b1927198fe386f3411d2", 5),
    "st-home-c": ("12c2de55944c28254124eb727b47b1d9acc1dcd87b6605bb62efbeec02fb69ff", 4),
    "wu-mobility": ("147ca82bfc59b6e83c713a78811a15731cf9cf32e5c765b2249045d484d3bc95", 1),
}
# 原图只示一侧。正文和点读已对调的第二侧，不再让本人自行转换左右。
SECOND_SIDE = {
    "臀肌 · 仰卧 4 字": "本侧示例，左踝搭右膝，双手抱右大腿后侧。",
    "胸椎旋转 · 穿针": "本侧示例，右手支撑，左手从右手与身体之间穿过，左肩着地。",
}
CAPTIONS = {
    "股四头肌": (True, "看扶墙的手和同侧抓踝的手，膝盖靠拢。"),
    "腘绳肌": (True, "看伸直的腿。背挺直，从髋部前倾。"),
    "臀肌 · 仰卧 4 字": (True, "原文以右侧为例，右踝搭左膝，双手抱左大腿后侧。"),
    "髋屈肌 · 跪姿弓步": (True, "看后腿跪地的一侧，髋向前送。"),
    "小腿 · 弓步压墙": (True, "看后腿伸直、脚跟压地的一侧。"),
    "背阔肌": (False, "看双手抓稳固定物、臀部向后坐的位置。"),
    "二头 · 墙面": (True, "看贴墙的手，拇指向下，身体转向另一侧。"),
    "胸椎旋转 · 穿针": (True, "原文示例中，左手支撑，右手从左手与身体之间穿过，右肩着地。"),
    "婴儿式": (False, "看双臂向前伸、额头触地的位置。"),
    "猫牛式": (False, "看四足支撑和背部的变化，按原文呼吸。"),
}
ATTRIBUTES = {
    "line": ("x1", "y1", "x2", "y2"),
    "circle": ("cx", "cy", "r"),
    "ellipse": ("cx", "cy", "rx", "ry"),
    "rect": ("x", "y", "width", "height"),
    "polyline": ("points",),
    "polygon": ("points",),
}


def coordinates(element, key, frames, duration):
    """逐帧读取原 SMIL 坐标。常量只存一次，折线每点的横纵坐标分别存放。"""
    animation = element.find(f"{{*}}animate[@attributeName='{key}']")
    if animation is None:
        values = [element.attrib[key]]
    else:
        values = animation.attrib["values"].split(";")
        if len(values) != frames or animation.get("dur") != duration:
            raise ValueError("同一图中存在不同的帧轴")
    rows = [[float(v) for v in item.replace(",", " ").split()] for item in values]
    for series in zip(*rows, strict=True):
        yield series if len(set(series)) > 1 else series[:1]



# 同一份发布物的正确演示区。图册中其余纠错、呼吸徽标、文字不作为示范。
EXTRA = {
    "wu-standing-cat": "e73682d7946c8efef104e1c2e9a03e1ac9b81ac0294f9fb9b98efe87a138dc9e",
    "st-home-b": "e29ed464fdef0fa120303abb87831176e73c92a99a3a557b05ce204f1f7296bc",
    "st-wrist": "da337d8c30e3098e3cde3ec73386ce4ef9827a07edf98436b528ccd73a0e4803",
    "wu-activate": "4f56ab7d1676d564f2c6f0f98afaaa9414167046f3bf0e67de73b3ae55a0597b",
    "wu-greatest": "2e8fd6ff3593b2187bab30660a8b108ea20201f21a4eb3c10c510eee2ac32a5a",
    "wu-home-extra": "24d4385fe1a2567000f35bdedf3b7e978c146c6bd0c332aab4aca8321c6118a3",
    "dead-bug": "75c401c82c82c400d22652848bc47a39edf5e0b69168a3757f3d54abc2a5668f",
    "shoulder-tap": "54e689b79e8946cb15fa4dd96630e21b184f04b41cac79d732e7411048fa5e12",
    "ytw": "34f6eef98b76587f1fb82ee7c64b107272ebb47d123c2da3df1d1e61b670351e",
}
# 同图中的面板从 0 起。单项大图仅取最前两栏，左右并排，完整保留原阶段。
SMALL = {
    "cooldown": [
        ("st-home-b", 0, "胸 · 门框拉伸", True, "看贴住门框的小臂，手肘与肩同高。"),
        ("st-home-b", 1, "后三角 · 横臂", True, "原例左手压住右上臂，避开手肘。"),
        ("st-home-b", 2, "三头 · 举臂屈肘", True, "原例右手摸向后背，左手轻推右手肘。"),
        ("st-wrist", 0, "先让指尖朝前", False, "红色标出手掌。手部特写中头朝右，指尖朝前。"),
        ("st-wrist", 1, "适应了：指尖朝向膝盖", False, "仅适应后查看。手部特写中头朝右，指尖朝膝盖。"),
    ],
    "warmup": [
        ("wu-activate", 0, "颈部侧屈", False, "只看头向肩膀慢慢侧倒，不绕圈。"),
        ("wu-activate", 1, "肩绕环", False, "看手指搭肩、手肘画圈的方向。"),
        ("wu-activate", 2, "扩胸 + 交叉", False, "看双臂水平后展和交叉抱肩。"),
        ("wu-mobility", 1, "髋绕环", False, "看手叉腰和髋部画圈，方向按原文。"),
        ("wu-mobility", 2, "前后摆腿", False, "看扶墙和前后摆动，按原文换腿。"),
        ("wu-home-extra", 0, "侧向摆腿", False, "看双手扶墙和腿在身前左右摆动。"),
        ("wu-home-extra", 1, "空手肩外旋", False, "看大臂贴住身体两侧，小臂向外打开。"),
    ],
    "standing": [
        ("wu-standing-cat", 0, "站姿猫牛式", False, "站姿示例。看双手持续扶稳长凳、双脚着地。"),
    ],
}
LARGE = {
    "wu-greatest": ("世界最伟大的拉伸", "斜前方", "原例右脚在前，左手撑地。按原文顺序看回到弓步与换边。"),
    "dead-bug": ("dead-bug", "俯视（从上往下看）", "成人原例先右腿配左手，收回后再换侧。俯视图中人的右手在下方。"),
    "shoulder-tap": ("shoulder-tap", "俯视（从上往下看）", "仅标准宽脚位。看支撑手和对侧肩，按原文自行换手。"),
    "ytw": ("ytw", "俯视（从上往下看）", "按原文分别完成各字母。示意依次展示 Y、T、W，不计组数。"),
}


def sheet_annotation(name, child):
    return (name in ("颈部侧屈", "肩绕环") and
            "#e11d48" in (child.get("stroke"), child.get("fill")))


def figure(groups, name, views, sided, hint):
    large = len(groups) == 2
    first = groups[0].find(".//{*}animate")
    frames = len(first.attrib["values"].split(";"))
    duration = first.attrib["dur"]
    tracks = {}
    shapes = []

    def visit(node, style, x, y=0, scale=1):
        kind = node.tag.split("}")[-1]
        if (kind == "text" or node.get("class") == "badge" or
                kind == "rect" and (node.get("rx") == "10" or "opacity" in node.attrib)):
            return
        style = {**style, **node.attrib}
        if kind == "g":
            transform = node.get("transform")
            if transform:
                # 手腕特写的两只手。朝膝盖的分栏原图旋转 180°，不可复用前一栏。
                hand = re.fullmatch(r"translate\(318\.0,(90|158)\.0\) scale\(1\.50\)( rotate\(180\))?", transform)
                if not hand or name not in ("先让指尖朝前", "适应了：指尖朝向膝盖"):
                    raise ValueError(f"{name} 变换未核")
                x, y, scale = 318, int(hand[1]), -1.5 if hand[2] else 1.5
            for child in node:
                visit(child, style, x, y, scale)
            return
        if kind == "path":
            # 两个手掌朝向箭头的直线段，控制点与端点共线。
            d = node.get("d")
            if d not in ("M332.0,123.0 Q347.0,123.0 362.0,123.0", "M304.0,123.0 Q289.0,123.0 274.0,123.0"):
                raise ValueError(f"{name} 未知路径")
            node = ET.Element("polyline", points=d.replace("M", "").replace("Q", ""))
            kind = "polyline"
        indices = []
        for key in ATTRIBUTES[kind]:
            for axis, values in enumerate(coordinates(node, key, frames, duration)):
                if key in ("width", "height", "r", "rx", "ry"):
                    values = tuple(v * abs(scale) for v in values)
                else:
                    horizontal = axis % 2 == 0 if key == "points" else key in ("x", "x1", "x2", "cx")
                    offset = x if horizontal else y
                    if scale < 0 and kind == "rect":
                        offset += scale * float(node.get("width" if key == "x" else "height"))
                    values = tuple(v * scale + offset for v in values)
                if not all(math.isfinite(v) and 0 <= v <= (840 if large else 420) for v in values):
                    raise ValueError(f"{name} 非法坐标")
                indices.append(tracks.setdefault(values, len(tracks)))
        shape = {"kind": kind, "coords": indices}
        for key in ("fill", "stroke"):
            if style.get(key, "none") != "none":
                shape[key] = int(style[key].removeprefix("#"), 16)
        if kind == "rect" and node.get("rx"):
            shape["rx"] = float(node.get("rx")) * abs(scale)
        if "stroke" in shape:
            shape["width"] = float(style["stroke-width"]) * abs(scale)
        if style.get("stroke-dasharray") == "4 4":
            shape["dash"] = True
        shapes.append(shape)

    for column, group in enumerate(groups):
        for child in group:
            # 颈部圈叉和编号、肩绕环的独立轨迹标注不属于人体，文字引用单列。
            if sheet_annotation(name, child):
                continue
            visit(child, {}, column * 420)
    out = dict(name=name, views=views, sided=sided, hint=hint, second=SECOND_SIDE.get(name), frames=frames,
               ms=round(float(duration.removesuffix("s")) * 1000), tracks=list(tracks), shapes=shapes)
    if large:
        out["large"] = True
    return out


def extract(directory):
    sheets = {}
    for sheet, digest in {**{k: v[0] for k, v in SHEETS.items()}, **EXTRA}.items():
        path = directory / (sheet + ".svg")
        data = path.read_bytes()
        if hashlib.sha256(data).hexdigest() != digest:
            raise ValueError(f"{path.name} 与已核原件不一致，请复审图示")
        sheets[sheet] = ET.fromstring(data).findall("{*}g")

    def small(sheet, index, name, sided, hint):
        group = sheets[sheet][index]
        title, *views = [x.text for x in group.findall("{*}text") if float(x.get("y")) in (26, 221)]
        if title != name or len(views) != 2 or sheet in SHEETS and index < SHEETS[sheet][1] and views[0] != "侧面":
            raise ValueError(f"{sheet} 图名或视角不符，预期 {name}")
        return figure([group], name, views, sided, hint)

    original = []
    for sheet, (_, count) in SHEETS.items():
        for index in range(count):
            name = list(CAPTIONS)[len(original)]
            original.append(small(sheet, index, name, *CAPTIONS[name]))
    packs = {"recovery": original, "preview": []}
    for pack, rows in SMALL.items():
        packs[pack] = [small(*row) for row in rows]
    for sheet, (name, other, hint) in LARGE.items():
        groups = sheets[sheet][:2]
        views = [group.find("{*}text").text for group in groups]
        if views != ["侧面", other] or groups[1].get("transform") != "translate(420.0,30.0)":
            raise ValueError(f"{sheet} 双栏错位")
        packs["warmup" if sheet == "wu-greatest" else "preview"].append(figure(groups, name, views, False, hint))
    return packs


def guide_index(packs):
    routes = []

    def register(scope, name, pack, panels, sided=False, hold=None):
        route = dict(scope=scope, name=name, pack=pack, panels=panels, sided=sided)
        if hold is not None:
            route["hold"] = hold
        routes.append(route)

    for entry in packs["recovery"]:
        name = entry["name"]
        if name == "猫牛式":
            register("warmup", name, "recovery", [name])
            continue
        for scope in ("rest", "cooldown"):
            # st-home-c 原第 1、4 组首帧为到位姿态，只用于单独的本项。
            hold = 0 if name in ("背阔肌", "婴儿式") else None
            register(scope, name, "recovery", [name], entry["sided"], hold)
    register("rest", "猫牛式和婴儿式", "recovery", ["猫牛式", "婴儿式"])
    for pack in SMALL.keys() | {"preview"}:
        for entry in packs[pack]:
            name = entry["name"]
            if pack != "cooldown" or entry["sided"]:
                register(pack, name, pack, [name], entry["sided"])
    register("cooldown", "手腕", "cooldown", ["先让指尖朝前", "适应了：指尖朝向膝盖"])
    return sorted(routes, key=lambda item: (item["scope"], item["name"]))


def encoded(items):
    return (json.dumps(items, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
            .replace('},{"name":', '},\n{"name":').replace('},{"kind":', '},\n{"kind":')
            .replace('},{"scope":', '},\n{"scope":') + "\n").encode()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--write", action="store_true")
    options = parser.parse_args()
    root = subprocess.check_output(["node", ROOT / "scripts/templates-path.mjs"], text=True).strip()
    packs = extract(Path(root) / "dist/img")
    files = {OUTPUT: encoded(packs["recovery"])}
    for pack, items in {**packs, "index": guide_index(packs)}.items():
        if pack != "recovery":
            files[OUTPUT.with_name(f"guide-figures-{pack}.json")] = encoded(items)
    stale = [path for path, data in files.items() if not path.is_file() or path.read_bytes() != data]
    if stale and not options.write:
        raise SystemExit("离线图示与成品不一致，请核对后运行 python3 scripts/recovery-figures.py --write：" +
                         "、".join(p.name for p in stale))
    for path in stale:
        path.write_bytes(files[path])
    print(f"已核对 {len(CAPTIONS)} 张双视角示意图，{len(files[OUTPUT]):,} 字节。"
          + " ".join(f"{key}={len(value)}" for key, value in packs.items() if key != "recovery"))
