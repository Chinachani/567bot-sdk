package bot567

import (
	"bytes"
	"errors"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	pb "github.com/Chinachani/567bot-protocol/bot567/v2"
	"google.golang.org/protobuf/proto"
)

func Message(blocks ...*pb.Block) *pb.Message { return &pb.Message{Blocks: blocks} }

// QuoteSource requests a quote of the invoking command, if the transport can
// resolve it. The plugin never supplies a message identifier.
func QuoteSource(blocks ...*pb.Block) *pb.Message {
	return &pb.Message{Blocks: blocks, QuoteSource: true}
}

// WithPrivateState attaches a conditional replacement without changing a shared reply.
func WithPrivateState(event *pb.Event, reply *pb.Message, data []byte) (*pb.Message, error) {
	if event.GetPrivateState() == nil || reply == nil || reply.PrivateUpdate != nil || len(data) > 4096 {
		return nil, errors.New("private update unavailable or invalid")
	}
	out := proto.CloneOf(reply)
	out.PrivateUpdate = &pb.PrivateState{Revision: event.PrivateState.Revision, Data: bytes.Clone(data)}
	return out, nil
}

// ReplyImage uses only the current event's image. Check GetImageHandle()
// first and return an explanatory text if the capability is unavailable.
func ReplyImage(event *pb.Event) *pb.Message {
	return Message(&pb.Block{Content: &pb.Block_ReplyImage{ReplyImage: event.GetImageHandle()}})
}
func Heading(s string) *pb.Block             { return &pb.Block{Content: &pb.Block_Heading{Heading: s}} }
func Paragraph(s string) *pb.Block           { return &pb.Block{Content: &pb.Block_Paragraph{Paragraph: s}} }
func Text(s string) *pb.Cell                 { return &pb.Cell{Text: s} }
func Prefill(label, command string) *pb.Cell { return &pb.Cell{Text: label, Prefill: command} }

type ActionOptions struct {
	Prompt        string // Request one quoted text reply before dispatch.
	SeparateReply bool   // Keep the menu and send the result separately. Requires an empty prompt.
}

// Action requests a sender-bound plugin command with at most one set of options.
func Action(label, command string, options ...ActionOptions) (*pb.Cell, error) {
	if command == "" || strings.TrimRightFunc(command, unicode.IsSpace) != command {
		return nil, errors.New("action command must be nonempty without trailing whitespace")
	}
	var opts ActionOptions
	if len(options) > 1 {
		return nil, errors.New("action accepts at most one set of options")
	}
	if len(options) == 1 {
		opts = options[0]
	}
	if opts.Prompt != "" && opts.SeparateReply {
		return nil, errors.New("Prompt and SeparateReply are mutually exclusive")
	}
	return &pb.Cell{Text: label, Action: &pb.CellAction{
		Command: command, Prompt: opts.Prompt, SeparateReply: opts.SeparateReply,
	}}, nil
}

func Field(label, value string) *pb.Field { return &pb.Field{Label: label, Value: value} }

func Card(title, body string, collapsed bool, fields ...*pb.Field) *pb.Block {
	return &pb.Block{Content: &pb.Block_Card{Card: &pb.Card{
		Title: title, Body: body, Collapsed: collapsed, Fields: fields,
	}}}
}

var resourceName = regexp.MustCompile(`^[a-z][a-z0-9_.-]{0,63}$`)

// CardWithResource asks the host to resolve a preset for this account and plugin.
func CardWithResource(title, body string, collapsed bool, resourceKey string, fields ...*pb.Field) (*pb.Block, error) {
	if resourceKey != "" && !resourceName.MatchString(resourceKey) {
		return nil, errors.New("invalid card resource key")
	}
	block := Card(title, body, collapsed, fields...)
	block.GetCard().ResourceKey = resourceKey
	return block, nil
}

func ItemList(ordered bool, items ...*pb.Cell) *pb.Block {
	return &pb.Block{Content: &pb.Block_ItemList{ItemList: &pb.ItemList{Ordered: ordered, Items: items}}}
}

func Row(cells ...*pb.Cell) *pb.Row { return &pb.Row{Cells: cells} }
func Table(columns []string, rows ...*pb.Row) *pb.Block {
	return &pb.Block{Content: &pb.Block_Table{Table: &pb.Table{Columns: columns, Rows: rows}}}
}
func Button(label, handler string) *pb.Button { return &pb.Button{Label: label, Handler: handler} }

type ButtonOptions struct {
	ChoiceGroup   uint32 // Zero is independent. Groups 1..255 span the whole menu.
	Style         pb.Button_Style
	VisitedLabel  string
	ConfirmPrompt string // Client display only. Check authorization in the handler.
	ConfirmText   string
	CancelText    string
}

var promptURL = regexp.MustCompile(`(?i)(//|www\.|(^|[^a-z0-9+.-])(https?|ftp|mailto|tel|data|javascript):)\S`)
var promptDomain = regexp.MustCompile(`(?i)(^|[^a-z0-9_-])[a-z0-9]([a-z0-9-]*[a-z0-9])?\.[a-z]{2,}($|[^a-z0-9_-])`)

func ButtonWithOptions(label, handler string, opts ButtonOptions) (*pb.Button, error) {
	if opts.ChoiceGroup > 255 {
		return nil, errors.New("choice group must be between 0 and 255")
	}
	if _, ok := pb.Button_Style_name[int32(opts.Style)]; !ok {
		return nil, errors.New("invalid button style")
	}
	if utf8.RuneCountInString(opts.VisitedLabel) > 10 {
		return nil, errors.New("visited label exceeds 10 characters")
	}
	if opts.ConfirmPrompt == "" && (opts.ConfirmText != "" || opts.CancelText != "") {
		return nil, errors.New("confirm and cancel text require a confirm prompt")
	}
	if utf8.RuneCountInString(opts.ConfirmPrompt) > 40 || promptURL.MatchString(opts.ConfirmPrompt) || promptDomain.MatchString(opts.ConfirmPrompt) {
		return nil, errors.New("confirm prompt must be at most 40 characters without URLs or bare domains")
	}
	if utf8.RuneCountInString(opts.ConfirmText) > 4 || utf8.RuneCountInString(opts.CancelText) > 4 {
		return nil, errors.New("confirm and cancel text must each be at most 4 characters")
	}
	return &pb.Button{
		Label: label, Handler: handler, ChoiceGroup: opts.ChoiceGroup, Style: opts.Style,
		VisitedLabel: opts.VisitedLabel, ConfirmPrompt: opts.ConfirmPrompt,
		ConfirmText: opts.ConfirmText, CancelText: opts.CancelText,
	}, nil
}

func Buttons(items ...*pb.Button) *pb.Block {
	return &pb.Block{Content: &pb.Block_Buttons{Buttons: &pb.Buttons{Items: items}}}
}
