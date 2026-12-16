"""Local Python workers for trusted development plugins and adapters."""

import hashlib
from collections.abc import Callable, Sequence

import grpc

from ._worker import Media, serve as _serve
from .adapter import Adapter
from .v2 import runtime_pb2 as wire
from .v2 import runtime_pb2_grpc as rpc


def heading(text: str) -> wire.Block:
    return wire.Block(heading=text)


def paragraph(text: str) -> wire.Block:
    return wire.Block(paragraph=text)


def prefill(label: str, command: str) -> wire.Cell:
    return wire.Cell(text=label, prefill=command)


def card(title: str, body: str = "", *, fields: Sequence[tuple[str, str]] = (),
         collapsed: bool = False) -> wire.Block:
    return wire.Block(card=wire.Card(
        title=title, body=body, collapsed=collapsed,
        fields=[wire.Field(label=k, value=v) for k, v in fields],
    ))


def item_list(items: Sequence[str | wire.Cell], *, ordered: bool = False) -> wire.Block:
    return wire.Block(item_list=wire.ItemList(
        items=[wire.Cell(text=c) if isinstance(c, str) else c for c in items],
        ordered=ordered,
    ))


def table(columns: Sequence[str], rows: Sequence[Sequence[str | wire.Cell]]) -> wire.Block:
    data = wire.Table(columns=columns)
    for cells in rows:
        if len(cells) != len(columns):
            raise ValueError("Column count mismatch")
        data.rows.add(cells=[wire.Cell(text=c) if isinstance(c, str) else c for c in cells])
    return wire.Block(table=data)


def buttons(*items: tuple[str, str]) -> wire.Block:
    return wire.Block(buttons=wire.Buttons(items=[
        wire.Button(label=label, handler=handler) for label, handler in items
    ]))


def message(*blocks: wire.Block, action_ttl_seconds: int = 0, quote_source: bool = False) -> wire.Message:
    return wire.Message(blocks=blocks, action_ttl_seconds=action_ttl_seconds, quote_source=quote_source)


def with_private_state(event: wire.Event, reply: wire.Message, data: bytes) -> wire.Message:
    """Replace this sender's state only if the supplied snapshot is still current."""
    if not event.HasField("private_state") or reply.HasField("private_update") or len(data) > 4096:
        raise ValueError("Private update unavailable or invalid")
    result = wire.Message()
    result.CopyFrom(reply)
    result.private_update.CopyFrom(wire.PrivateState(revision=event.private_state.revision, data=data))
    return result


def reply_image(event: wire.Event) -> wire.Message:
    """Reply once with the current command's image, without downloading it."""
    if not event.image_handle:
        raise ValueError("No image handle for this command")
    return message(wire.Block(reply_image=event.image_handle))


class Plugin(rpc.PluginServicer):
    def __init__(self, plugin_id: str, commands: Sequence[str], handlers: Sequence[str],
                 handle: Callable[[wire.Event], wire.Message | Media], *,
                 required_features: Sequence[str] = ()):
        self.manifest = wire.Manifest(api_version=2, plugin_id=plugin_id,
                                      commands=commands, handlers=handlers,
                                      required_features=required_features)
        self.handle = handle

    def Handshake(self, request, context):
        if request.api_version != 2 or not set(self.manifest.required_features).issubset(request.features):
            context.abort(grpc.StatusCode.FAILED_PRECONDITION, "Unsupported API")
        return self.manifest

    def _dispatch(self, request, context):
        kind = request.WhichOneof("content")
        if not ((kind == "handler" and request.handler in self.manifest.handlers)
                or (kind == "text" and request.text.partition(" ")[0] in self.manifest.commands)):
            context.abort(grpc.StatusCode.PERMISSION_DENIED, "Unregistered operation")
        try:
            reply = self.handle(request)
        except Exception:
            context.abort(grpc.StatusCode.INTERNAL, "Plugin operation failed")
        if not isinstance(reply, (Media, wire.Message)):
            context.abort(grpc.StatusCode.INTERNAL, "Invalid plugin reply")
        return reply

    def Handle(self, request, context):
        response = self._dispatch(request, context)
        if isinstance(response, Media):
            response.source.close()
            context.abort(grpc.StatusCode.FAILED_PRECONDITION, "Media unavailable")
        return response

    def HandleStream(self, request, context):
        if not request.media_limits:
            context.abort(grpc.StatusCode.PERMISSION_DENIED, "Media unavailable")
        response = self._dispatch(request, context)
        if not isinstance(response, Media):
            yield wire.ReplyFrame(message=response)
            return
        with response.source as src:
            left = response.size
            if not any(x.mime == response.mime and 0 < left <= x.max_bytes
                       for x in request.media_limits):
                context.abort(grpc.StatusCode.INVALID_ARGUMENT, "Unsupported media")
            yield wire.ReplyFrame(media=wire.MediaHeader(
                name=response.name, mime=response.mime, size=left))
            digest = hashlib.sha256()
            while left and context.is_active():
                n = min(32768, left)
                block = bytearray()
                while len(block) < n:
                    data = src.read(n - len(block))
                    if not data or len(data) > n - len(block):
                        context.abort(grpc.StatusCode.INVALID_ARGUMENT, "Invalid length")
                    block.extend(data)
                digest.update(block)
                yield wire.ReplyFrame(chunk=bytes(block))
                left -= n
            if not context.is_active():
                return
            if src.read(1) != b"":
                context.abort(grpc.StatusCode.INVALID_ARGUMENT, "Invalid length")
            yield wire.ReplyFrame(sha256=digest.digest())

    def serve(self, path: str) -> None:
        _serve(path, self, rpc.add_PluginServicer_to_server)
