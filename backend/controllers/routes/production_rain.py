"""Chuva da Produção Agrícola: quadro por unidade, lançamento do turno e informativo.

O quadro e o lançamento dependem da permissão da área. O informativo também tem permissão
independente de emissão. As chamadas respeitam as unidades liberadas para a conta.
"""
from http import HTTPStatus

from ...models.module_access import production_area_allowed, user_can
from ...models.production_rain import (
    production_rain_board,
    production_rain_report,
    production_rain_shift_form,
    save_production_rain_shift,
)
from ...models.field_rain import REPORT_UNIT_ORDER
from ...models.production_rain_points import list_rain_points, save_rain_point

AREA = "production_rain"


def _allowed_units(user, *, for_report: bool = False) -> tuple[str, ...]:
    if user["role"] == "admin":
        return REPORT_UNIT_ORDER
    access = user["production_access"]
    can_emit = for_report and access.get("enabled") and user_can(user, "emission_production_rain")
    if not can_emit and not production_area_allowed(user["module_access"], access, AREA):
        return ()
    units = access.get("units") or ()
    return tuple(code for code in REPORT_UNIT_ORDER if code in units)


def _check_unit(user, unit) -> None:
    if str(unit or "").strip().upper() not in _allowed_units(user):
        raise PermissionError("Unidade não liberada para a Chuva da Produção Agrícola.")


def handle(req):
    path, method, user = req.path, req.method, req.user
    if not path.startswith("/api/production-rain"):
        return None
    if not user:
        return req.unauthorized()

    if path == "/api/production-rain" and method == "GET":
        def board():
            _check_unit(user, req.param("unit"))
            return req.json(HTTPStatus.OK, production_rain_board(req.param("unit"), req.param("date"), req.param("shift")))
        return req.guarded(board, bad_request=ValueError)

    if path == "/api/production-rain/report" and method == "GET":
        def report():
            units = _allowed_units(user, for_report=True)
            if not units:
                raise PermissionError("Nenhuma unidade liberada para a Chuva da Produção Agrícola.")
            return req.json(HTTPStatus.OK, production_rain_report(req.param("date"), req.param("shift"), units=units))
        return req.guarded(report, bad_request=ValueError)

    if path == "/api/production-rain/shift" and method == "GET":
        def form():
            _check_unit(user, req.param("unit"))
            return req.json(HTTPStatus.OK, production_rain_shift_form(req.param("unit"), req.param("date"), req.param("shift")))
        return req.guarded(form, bad_request=ValueError)

    if path == "/api/production-rain/shift" and method == "PUT":
        def save():
            payload = req.body()
            _check_unit(user, payload.get("unit"))
            if payload.get("volumes") and not payload.get("revision"):
                raise ValueError("Reabra Lançar chuva para conferir a medição atual antes de salvar.")
            return req.json(HTTPStatus.OK, save_production_rain_shift(payload, user["id"]))
        return req.guarded(save, bad_request=ValueError)

    if path == "/api/production-rain/points" and method == "GET":
        def points():
            if req.param("scope") == "all":
                units = _allowed_units(user)
                if not units:
                    raise PermissionError("Nenhuma unidade liberada para a Chuva da Produção Agrícola.")
                return req.json(HTTPStatus.OK, {"points": list_rain_points(units, user["id"])})
            unit = req.param("unit")
            _check_unit(user, unit)
            return req.json(HTTPStatus.OK, {"points": list_rain_points(unit, user["id"])})
        return req.guarded(points, bad_request=ValueError)

    if path == "/api/production-rain/points" and method == "PUT":
        def save_point():
            payload = req.body()
            _check_unit(user, payload.get("unit"))
            return req.json(HTTPStatus.OK, save_rain_point(payload, user["id"]))
        return req.guarded(save_point, bad_request=ValueError)

    return None
