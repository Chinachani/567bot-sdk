package bot567

import (
	"bytes"
	"encoding/binary"
	"errors"
	"image/jpeg"

	pb "github.com/Chinachani/567bot-protocol/bot567/v2"
)

// ReadImageInput returns (nil, nil) without access. Check Unavailable before
// testing len(Jpeg). The returned bytes belong to the caller.
func ReadImageInput(event *pb.Event) (*pb.ImageInput, error) {
	input := event.GetImageInput()
	if input == nil {
		return nil, nil
	}
	_, callback := event.GetContent().(*pb.Event_Handler)
	if callback || len(input.Jpeg) != 0 && (input.Unavailable || !validThumbnail(input.Jpeg)) {
		return nil, errors.New("invalid image input")
	}
	return &pb.ImageInput{Jpeg: bytes.Clone(input.Jpeg), Unavailable: input.Unavailable}, nil
}

func validThumbnail(data []byte) bool {
	if len(data) > 32768 {
		return false
	}
	config, err := jpeg.DecodeConfig(bytes.NewReader(data))
	if err != nil || config.Width < 1 || config.Width > 320 || config.Height < 1 || config.Height > 320 {
		return false
	}
	// The decoder skips metadata and trailing data. Accept only a plain JFIF
	// header and require the first end-of-image marker to terminate the input.
	inScan := false
	for pos := 2; pos+2 <= len(data); {
		if inScan {
			offset := bytes.IndexByte(data[pos:], 0xff)
			if offset < 0 || pos+offset+1 >= len(data) {
				return false
			}
			pos += offset
		}
		if data[pos] != 0xff {
			return false
		}
		marker := data[pos+1]
		pos += 2
		if marker == 0xff {
			pos--
			continue
		}
		if inScan && (marker == 0 || marker >= 0xd0 && marker <= 0xd7) {
			continue
		}
		if marker == 0xd9 {
			if pos != len(data) {
				return false
			}
			_, err := jpeg.Decode(bytes.NewReader(data))
			return err == nil
		}
		if pos+2 > len(data) {
			return false
		}
		size := int(binary.BigEndian.Uint16(data[pos:]))
		if size < 2 || pos+size > len(data) {
			return false
		}
		switch marker {
		case 0xe0:
			if size != 16 || string(data[pos+2:pos+7]) != "JFIF\x00" || binary.BigEndian.Uint16(data[pos+14:]) != 0 {
				return false
			}
		case 0xc0, 0xc1, 0xc2, 0xc4, 0xdb, 0xdd, 0xda:
		default:
			return false
		}
		inScan = marker == 0xda
		pos += size
	}
	return false
}
