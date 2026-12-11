"""Chuva CTT: quadro de 3 dias por unidade, lançamento do turno e informativo da emissão global."""
from http import HTTPStatus

from ...models.field_rain import field_rain_board, field_rain_report, field_rain_shift_form, save_field_rain_shift


def handle(req):
    path, method, user = req.path, req.method, req.user

    if path == "/api/field-rain" and method == "GET":
        if not user:
            return req.unauthorized()
        return req.guarded(lambda: req.json(HTTPStatus.OK, field_rain_board(
            req.param("unit"), req.param("date"), req.param("shift"),
        )), bad_request=ValueError, forbidden=False)

    if path == "/api/field-rain/report" and method == "GET":
        if not user:
            return req.unauthorized()
        return req.guarded(lambda: req.json(HTTPStatus.OK, field_rain_report(
            req.param("date"), req.param("shift"),
        )), bad_request=ValueError, forbidden=False)

    if path == "/api/field-rain/shift" and method == "GET":
        if not user:
            return req.unauthorized()
        return req.guarded(lambda: req.json(HTTPStatus.OK, field_rain_shift_form(
            req.param("unit"), req.param("date"), req.param("shift"),
        )), bad_request=ValueError, forbidden=False)

    if path == "/api/field-rain/shift" and method == "PUT":
        if not user:
            return req.unauthorized()
        return req.guarded(lambda: req.json(HTTPStatus.OK, save_field_rain_shift(req.body(), user["id"])),
                           bad_request=ValueError, forbidden=False)

    return None
