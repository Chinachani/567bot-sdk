package bot567

import (
	"errors"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	pb "github.com/Chinachani/567bot-protocol/bot567/v2"
)

type PhotoActionOptions struct {
	Caption          string
	ReplyAction      uint32 // One-based row-major prompt index, or zero to disable direct replies.
	ActionTTLSeconds uint32 // Zero selects the default of 300 seconds.
}

// PhotoActions builds controls for one photo. HandleStream also checks command ownership.
func PhotoActions(rows []*pb.Row, opts PhotoActionOptions) (*pb.PhotoActions, error) {
	actions := &pb.PhotoActions{
		Rows: rows, Caption: opts.Caption, ReplyAction: opts.ReplyAction, ActionTtlSeconds: opts.ActionTTLSeconds,
	}
	if err := validatePhotoActions(actions, nil); err != nil {
		return nil, err
	}
	return actions, nil
}

func photoLine(text string, limit int) bool {
	return utf8.ValidString(text) && utf8.RuneCountInString(text) <= limit && strings.TrimSpace(text) != "" &&
		strings.IndexFunc(text, func(r rune) bool {
			return unicode.IsControl(r) || unicode.Is(unicode.Cf, r) && r != '\u200d' || r == '\u2028' || r == '\u2029'
		}) < 0
}

func validatePhotoActions(actions *pb.PhotoActions, commands []string) error {
	if len(actions.Rows) < 1 || len(actions.Rows) > 8 || actions.ActionTtlSeconds > 300 {
		return errors.New("invalid photo action rows or lifetime")
	}
	if actions.Caption != "" && !photoLine(actions.Caption, 128) {
		return errors.New("invalid photo caption")
	}
	var count uint32
	for _, row := range actions.Rows {
		if len(row.GetCells()) < 1 || len(row.Cells) > 4 {
			return errors.New("expected 1 to 4 actions per row")
		}
		for _, cell := range row.Cells {
			count++
			action := cell.GetAction()
			if count > 24 || action == nil || cell.Prefill != "" || !photoLine(cell.Text, 32) {
				return errors.New("invalid photo action cell")
			}
			limit := 256
			if action.Prompt != "" {
				limit = 254
				if action.SeparateReply || !photoLine(action.Prompt, 64) {
					return errors.New("invalid photo action prompt")
				}
			} else if count == actions.ReplyAction {
				return errors.New("reply action must select a prompt")
			}
			if !photoLine(action.Command, limit) || action.Command != strings.TrimSpace(action.Command) {
				return errors.New("invalid photo action command")
			}
			command, _, _ := strings.Cut(action.Command, " ")
			if commands != nil && !slices.Contains(commands, command) {
				return errors.New("unregistered photo action command")
			}
		}
	}
	if actions.ReplyAction > count {
		return errors.New("reply action is out of range")
	}
	return nil
}
