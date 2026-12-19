"""Relatório gerencial da balança (Posição de Campo) em Excel.

Abas: Resumo (indicadores das 4 unidades e total), Hora a hora (colunas da aba Chegada),
Turnos (A, B e C), Troca de cana (frentes entregando em outra unidade; o ATR entra na média
da unidade que recebeu) e Frentes (pesagem por frente). Os números são os mesmos da tela e
da imagem: resumo de ``weighing_summary`` (dia e horas do último SELECT importado) e
frentes/indústria da posição.
"""
from __future__ import annotations

from datetime import datetime
from decimal import Decimal, ROUND_HALF_UP
from typing import Any

from ..services.field_status import field_status
from ..services.operational_shifts import FIELD_TIMEZONE, unit_timezone
from ..services.xlsx_writer import build_xlsx
from .field_statuses import custom_field_statuses
from .storage import connection
from .units import parse_br_number, list_units, unit_position_before
from .weighings import position_manual_atr, weighing_summary

XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


def _time(timestamp: int | None, unit_code: str) -> str:
    """Horário local da unidade (Polo MS: uma hora a menos que Brasília)."""
    return datetime.fromtimestamp(timestamp, unit_timezone(unit_code)).strftime("%d/%m/%Y %H:%M") if timestamp else ""


def _diff(a, b):
    return round(a - b, 1) if a is not None and b is not None else None


def _position_indicators(unit: dict[str, Any], statuses: dict) -> dict[str, Any]:
    rows = [row for row in unit.get("rows") or []
            if isinstance(row, list) and (str(row[0] or "").strip() or str(row[1] or "").strip())]
    groups = [field_status(row[3], statuses)["group"] if len(row) > 3 else None for row in rows]
    metrics = unit.get("metrics") or []
    industry = parse_br_number(str(metrics[0][2])) if metrics and len(metrics[0]) > 2 else None
    return {
        "fronts": len(rows),
        "active": groups.count("active"),
        "all_stopped": bool(groups) and all(group == "stopped" for group in groups),
        "industry": industry,
        "manual_atr": position_manual_atr(unit),
    }


def build_weighing_report(work_date: Any = None, at_time: Any = None, *,
                         historical_position: bool = False) -> tuple[bytes, str]:
    summary = weighing_summary(work_date, at_time=at_time, include_shift_totals=True,
                               historical_position=historical_position)
    positions = {}
    if historical_position:
        for unit in summary["units"]:
            saved = unit_position_before(unit["code"], unit["position_until"])
            if saved:
                positions[unit["code"]] = saved["unit"]
    else:
        positions = {unit.get("code"): unit for unit in list_units()}
    with connection() as conn:
        statuses = custom_field_statuses(conn)
    positions = {code: _position_indicators(unit, statuses) for code, unit in positions.items()}
    day = summary["work_date"]

    header = ["Unidade", "Frentes em atividade", "Frentes", "Indústria (t/h)", "Moagem turno (t/h)", "% da indústria",
              "Entrega turno (t/h)", "Diferença turno (t/h)", "Moagem últ. 3 h (t/h)", "Entrega últ. 3 h (t/h)",
              "Estoque (cargas)", "ATR geral (kg/t)", "Processado dia (t)", "Cana entregue dia (t)",
              "Projeção moagem (t)", "Projeção entrega (t)", "Turno", "Fechamento até"]
    resumo = [["Relatório gerencial · Balança CTT"], ["Dia", day],
              ["Fechamento", f"às {at_time}" if at_time else "até a última hora do SELECT importado"],
              ["Gerado em", datetime.now(FIELD_TIMEZONE).strftime("%d/%m/%Y %H:%M")], [], header]
    hours_rows = [["Unidade", "Hora", "Turno", "Moagem (t)", "Cargas pesadas", "Densidade (t)", "Qtd. CVs", "Cana entregue (t)", "Diferença (t)"]]
    shift_rows = [["Unidade", "Turno", "Horas", "Moagem total (t)", "Entrega total (t)", "Diferença (t)", "Média moagem (t/h)", "Média entrega (t/h)"]]
    front_rows = [["Unidade", "Frente", "Setor", "Seção", "Cargas", "Toneladas", "ATR (kg/t)", "Frente de outra unidade"]]
    totals = {"active": 0, "fronts": 0, "milling": [], "delivery": [], "stock": [], "day": [], "delivery_day": [], "projection": []}
    atr_weight_t = atr_tons = Decimal(0)
    for unit in summary["units"]:
        code = unit["code"]
        position = positions.get(code, {"fronts": 0, "active": 0, "industry": None})
        projection_stopped = unit["zero_milling_at_latest_close"] and position.get("all_stopped", False)
        has = unit["loads_day"] > 0 or unit["zero_milling_at_latest_close"]
        share = (round(unit["milling_shift_tph"] / position["industry"] * 100, 1)
                 if has and position["industry"] and unit["milling_shift_tph"] is not None else None)
        value = lambda key: unit[key] if has else None  # noqa: E731
        projection = None if projection_stopped else value("milling_projection_t")
        delivery_projection = None if projection_stopped else value("delivery_projection_t")
        atr = position.get("manual_atr") if historical_position else unit["atr_confirmed"]
        pending = unit["atr_confirmation_required"] and atr is None
        resumo.append([code, position["active"], position["fronts"], position["industry"], value("milling_shift_tph"), share,
                       value("delivery_shift_tph"), _diff(value("delivery_shift_tph"), value("milling_shift_tph")),
                       value("milling_last3h_tph"), value("delivery_last3h_tph"), unit["stock_loads"],
                       "Aguardando conferência" if pending else atr,
                       value("milling_day_t"), value("delivery_day_t"),
                       "Unidade parada" if projection_stopped else projection, delivery_projection,
                       unit["shift"], _time(unit["closed_until"] - 1 if unit["closed_until"] else None, code)])
        totals["active"] += position["active"]
        totals["fronts"] += position["fronts"]
        # Mesma ponderação da imagem CTT, inclusive quando o analista corrigiu o processado.
        if has and atr is not None and unit["atr_milling_t"] > 0:
            weight = Decimal(str(unit["atr_milling_t"]))
            atr_weight_t += weight
            atr_tons += Decimal(str(atr)) * weight
        for key, source in (("milling", "milling_shift_tph"), ("delivery", "delivery_shift_tph"),
                            ("day", "milling_day_t"), ("delivery_day", "delivery_day_t")):
            if value(source) is not None:
                totals[key].append(value(source))
        totals["stock"].append(unit["stock_loads"])
        if projection is not None:
            totals["projection"].append(projection)
        for item in unit["hours"]:
            hours_rows.append([code, f"{item['hour']:02d}:00", item["shift"], item["milling_t"], item["loads"], item["density_t"],
                               item["trucks"], item["delivery_t"], _diff(item["delivery_t"], item["milling_t"])])
        for shift, item in unit["shift_totals"].items():
            milling, delivery = item["milling_t"], item["delivery_t"]
            shift_rows.append([code, shift, item["hours"], milling, delivery, _diff(delivery, milling),
                               item["milling_tph"], item["delivery_tph"]])
        for front in unit["fronts"]:
            front_rows.append([code, front["front"], front["sector"], front["section"], front["loads"], front["tons"], front["atr"],
                               front["home_unit"] if front["external"] else ""])
    total_atr = (float((atr_tons / atr_weight_t).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))
                 if atr_weight_t else None)
    resumo.append(["Total", totals["active"], totals["fronts"], None, round(sum(totals["milling"]), 1) if totals["milling"] else None, None,
                   round(sum(totals["delivery"]), 1) if totals["delivery"] else None, None, None, None, sum(totals["stock"]),
                   total_atr,
                   round(sum(totals["day"]), 1) if totals["day"] else None, round(sum(totals["delivery_day"]), 1) if totals["delivery_day"] else None,
                   round(sum(totals["projection"]), 1) if totals["projection"] else None, None, None, None])
    resumo.append([])
    resumo.append(["ATR total ponderado pela moagem do dia das unidades com ATR geral informado no Preencher."])
    resumo.append(["% da indústria = moagem do turno ÷ indústria digitada no Preencher."])

    exchange = [["Frente", "Unidade dona", "Entregou em", "Cargas", "Toneladas", "ATR (kg/t)", "ATR entra na média de"]]
    for item in summary["support"]:
        exchange.append([item["front"], item["from_unit"], item["to_unit"], item["loads"], item["tons"], item["atr"], item["to_unit"]])

    content = build_xlsx([
        ("Resumo", resumo, 6),
        ("Hora a hora", hours_rows, 1),
        ("Turnos", shift_rows, 1),
        ("Troca de cana", exchange, 1),
        ("Frentes", front_rows, 1),
    ])
    suffix = f"-{str(at_time).replace(':', 'h')}" if at_time else ""
    return content, f"Relatorio-gerencial-{day}{suffix}.xlsx"
