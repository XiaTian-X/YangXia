"""从已审的发布物重建两端共用的无脚本图形数据。默认只核对，更新时显式加 --write。"""
import argparse
import hashlib
import json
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


def figure(group, expected):
    name, *views = (x.text for x in group.findall("{*}text"))
    if name != expected or len(views) != 2 or views[0] != "侧面":
        raise ValueError(f"图名或视角不符，预期 {expected}")
    sided, hint = CAPTIONS[name]
    first = group.find(".//{*}animate")
    frames = len(first.attrib["values"].split(";"))
    duration = first.attrib["dur"]
    tracks = {}
    shapes = []

    def visit(node, style):
        kind = node.tag.split("}")[-1]
        if kind == "text" or node.get("class") == "badge" or node.get("rx") == "10" and kind == "rect":
            return  # 名称和视角用原生文字展示，卡片边框及动图徽标不入画。
        style = {**style, **node.attrib}
        if kind == "g":
            for child in node:
                visit(child, style)
            return
        indices = []
        for key in ATTRIBUTES[kind]:
            for values in coordinates(node, key, frames, duration):
                indices.append(tracks.setdefault(values, len(tracks)))
        shape = {"kind": kind, "coords": indices}
        for key in ("fill", "stroke"):
            if style.get(key, "none") != "none":
                shape[key] = int(style[key].removeprefix("#"), 16)
        if "stroke" in shape:
            shape["width"] = float(style["stroke-width"])
        if style.get("stroke-dasharray") == "4 4":
            shape["dash"] = True
        shapes.append(shape)

    for child in group:
        visit(child, {})
    return dict(name=name, views=views, sided=sided, hint=hint, second=SECOND_SIDE.get(name), frames=frames,
                ms=round(float(duration.removesuffix("s")) * 1000), tracks=list(tracks), shapes=shapes)


def generate(directory):
    figures = []
    for sheet, (digest, count) in SHEETS.items():
        path = directory / (sheet + ".svg")
        data = path.read_bytes()
        if hashlib.sha256(data).hexdigest() != digest:
            raise ValueError(f"{path.name} 与已核原件不一致，请复审图示")
        groups = ET.fromstring(data).findall("{*}g")
        for index in range(count):
            figures.append(figure(groups[index], list(CAPTIONS)[len(figures)]))
    return json.dumps(figures, ensure_ascii=False, separators=(",", ":")).replace(
        '},{"name":', '},\n{"name":').replace('},{"kind":', '},\n{"kind":') + "\n"


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--write", action="store_true")
    options = parser.parse_args()
    root = subprocess.check_output(["node", ROOT / "scripts/templates-path.mjs"], text=True).strip()
    generated = generate(Path(root) / "dist/img").encode()
    if options.write:
        OUTPUT.parent.mkdir(parents=True, exist_ok=True)
        OUTPUT.write_bytes(generated)
    elif not OUTPUT.is_file() or OUTPUT.read_bytes() != generated:
        raise SystemExit("离线图示与成品不一致，请核对后运行 python3 scripts/recovery-figures.py --write")
    print(f"已核对 {len(CAPTIONS)} 张双视角示意图，{len(generated):,} 字节")
