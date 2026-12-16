"""Local Python workers for trusted development plugins and adapters."""

import hashlib
import re
from collections.abc import Callable, Sequence

import grpc

from ._image_input import read_image_input
from ._photo_actions import photo_actions, validate_photo_actions as _validate_photo_actions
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


def action(label: str, command: str, *, prompt: str = "", separate_reply: bool = False) -> wire.Cell:
    """Request a sender-bound plugin command, optionally after one quoted reply."""
    if not command or command != command.rstrip():
        raise ValueError("Action command must be nonempty without trailing whitespace")
    if prompt and separate_reply:
        raise ValueError("prompt and separate_reply are mutually exclusive")
    return wire.Cell(text=label, action=wire.CellAction(
        command=command, prompt=prompt, separate_reply=separate_reply,
    ))


def card(title: str, body: str = "", *, fields: Sequence[tuple[str, str]] = (),
         collapsed: bool = False, resource_key: str = "") -> wire.Block:
    if resource_key and not re.fullmatch(r"[a-z][a-z0-9_.-]{0,63}", resource_key):
        raise ValueError("Invalid card resource_key")
    return wire.Block(card=wire.Card(
        title=title, body=body, collapsed=collapsed, resource_key=resource_key,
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


_PROMPT_URL = re.compile(r"(//|www\.|(?:^|[^a-z0-9+.-])(?:https?|ftp|mailto|tel|data|javascript):)\S", re.I)
_PROMPT_DOMAIN = re.compile(
    r"(^|[^a-z0-9_-])[a-z0-9]([a-z0-9-]*[a-z0-9])?\.[a-z]{2,}($|[^a-z0-9_-])",
    re.I | re.ASCII,
)


def button(label: str, handler: str, *, choice_group: int = 0,
           style: wire.Button.Style = wire.Button.DEFAULT, visited_label: str = "",
           confirm_prompt: str = "", confirm_text: str = "", cancel_text: str = "") -> wire.Button:
    """Build a callback button. The client prompt does not authorize the action."""
    if type(choice_group) is not int or not 0 <= choice_group <= 255:
        raise ValueError("choice_group must be an integer from 0 to 255")
    if style not in wire.Button.Style.values():
        raise ValueError("Invalid button style")
    if len(visited_label) > 10:
        raise ValueError("visited_label exceeds 10 characters")
    if not confirm_prompt and (confirm_text or cancel_text):
        raise ValueError("confirm_text and cancel_text require confirm_prompt")
    if len(confirm_prompt) > 40 or _PROMPT_URL.search(confirm_prompt) or _PROMPT_DOMAIN.search(confirm_prompt):
        raise ValueError("confirm_prompt must be at most 40 characters without URLs or bare domains")
    if len(confirm_text) > 4 or len(cancel_text) > 4:
        raise ValueError("confirm_text and cancel_text must each be at most 4 characters")
    return wire.Button(
        label=label, handler=handler, choice_group=choice_group, style=style,
        visited_label=visited_label, confirm_prompt=confirm_prompt,
        confirm_text=confirm_text, cancel_text=cancel_text,
    )


def buttons(*items: tuple[str, str] | wire.Button) -> wire.Block:
    return wire.Block(buttons=wire.Buttons(items=[
        item if isinstance(item, wire.Button) else button(*item) for item in items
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
        allow_photo = request.photo_actions
        limits = [(limit.mime, limit.max_bytes) for limit in request.media_limits]
        response = self._dispatch(request, context)
        if not isinstance(response, Media):
            yield wire.ReplyFrame(message=response)
            return
        with response.source as src:
            left = response.size
            if not any(mime == response.mime and 0 < left <= maximum for mime, maximum in limits):
                context.abort(grpc.StatusCode.INVALID_ARGUMENT, "Unsupported media")
            header = wire.MediaHeader(name=response.name, mime=response.mime, size=left)
            if response.actions is None:
                yield wire.ReplyFrame(media=header)
            else:
                if not allow_photo:
                    context.abort(grpc.StatusCode.PERMISSION_DENIED, "Photo actions unavailable")
                if response.mime not in ("image/png", "image/jpeg"):
                    context.abort(grpc.StatusCode.INVALID_ARGUMENT, "Unsupported photo type")
                try:
                    _validate_photo_actions(response.actions, self.manifest.commands)
                except ValueError:
                    context.abort(grpc.StatusCode.INVALID_ARGUMENT, "Invalid photo actions")
                yield wire.ReplyFrame(photo=wire.PhotoReply(media=header, actions=response.actions))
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
