"""Export available SQLite bean cards for the WeChat inventory importer."""

import argparse
import json
from contextlib import closing
from pathlib import Path
import sqlite3


def export_rows(db_path):
    uri = db_path.resolve(strict=True).as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True)) as conn:
        conn.row_factory = sqlite3.Row
        available = {row["name"] for row in conn.execute("PRAGMA table_info(beans)")}
        required = {"id", "bean_name", "net_weight"}
        if not required <= available:
            raise ValueError("所选 SQLite 文件缺少豆卡表或必要字段")
        cols = ["id", "bean_name", "net_weight"]
        for name in ("roaster", "origin", "country", "region", "process", "variety_name",
                     "roast_date", "storage_state", "total_weight", "price_total", "ag_color", "ag_estimated"):
            cols.append(name if name in available else f"NULL AS {name}")
        for path, name in (("flavor", "flavor"), ("roastLevel", "roast_level")):
            cols.append(
                f"CASE WHEN json_valid(import_json) THEN json_extract(import_json, '$.{path}') END AS {name}"
                if "import_json" in available else f"NULL AS {name}"
            )
        return list(conn.execute("SELECT " + ", ".join(cols) + " FROM beans WHERE net_weight > 0 ORDER BY id"))


def bean_card(row, include_price):
    flavor = row["flavor"]
    if isinstance(flavor, str):
        try:
            words = json.loads(flavor)
        except ValueError:
            words = flavor
        if isinstance(words, list):
            flavor = "、".join(x for x in words if isinstance(x, str))
    places = dict.fromkeys(x for x in (row["country"], row["origin"], row["region"]) if x)
    bean = {
        "id": str(row["id"]), "name": row["bean_name"], "remaining_grams": row["net_weight"],
        "total_grams": row["total_weight"], "ag_color": row["ag_color"] if row["ag_color"] is not None else 90,
        "ag_estimated": row["ag_color"] is None or row["ag_estimated"] != 0,
        "roaster": row["roaster"] or "", "origin": " · ".join(places), "process": row["process"] or "",
        "variety": row["variety_name"] or "", "roast_date": row["roast_date"] or "",
        "flavor": flavor if isinstance(flavor, str) else "", "roast_level": str(row["roast_level"] or ""),
        "storage_state": row["storage_state"] or "",
    }
    if include_price and row["price_total"] is not None:
        bean["price_total"] = row["price_total"]
    return bean


def main():
    parser = argparse.ArgumentParser(description="只读导出当前有余量的豆卡。仅供制作人迁移库存。")
    parser.add_argument("--db", type=Path, required=True, help="桌面工作台 SQLite 文件")
    parser.add_argument("--out", type=Path, required=True, help="仓库外尚不存在的 .json 文件")
    parser.add_argument("--include-price", action="store_true", help="同时导出采购总价，仅与制作人分享")
    args = parser.parse_args()
    output = args.out.expanduser().resolve()
    if output.suffix.lower() != ".json" or any((p / ".git").exists() for p in output.parents):
        parser.error("请选择 Git 仓库之外的 .json 文件")
    try:
        cards = [bean_card(row, args.include_price) for row in export_rows(args.db.expanduser())]
        data = {"format": "brewflow.inventory.v1", "beans": cards}
        with output.open("x", encoding="utf-8") as handle:
            json.dump(data, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
    except (ValueError, OSError, sqlite3.Error) as exc:
        parser.error(str(exc))
    print(f"已导出 {len(cards)} 张有余量的豆卡到 {output}")


if __name__ == "__main__":
    main()
