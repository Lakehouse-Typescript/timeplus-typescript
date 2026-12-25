;; Finds one value in each of many JSON texts by names and positions, and makes sure on the way that all of the text is valid. Places after
;; an error are -1 if the text is not valid, and -2 if it has something that is left to the parser in JavaScript. The first 2048 bytes of
;; the memory are for notes: at 0, whether a string had a backslash; from 16 on, the opening brackets around the place.
;;
;; Not every step looks whether the text is over. A text that is not complete goes on into the next one, and that comes out because the last
;; value then does not end where the text does. Behind the last text there are zeros, which stop everything.

;; The place of the next byte that is no space.
(func $json_space (param $p i32) (param $end i32) (result i32)
	(local $byte i32)
	(block $done
		(loop $next
			(br_if $done (i32.ge_u (local.get $p) (local.get $end)))
			(local.set $byte (i32.load8_u (local.get $p)))
			(br_if $done (i32.gt_u (local.get $byte) (i32.const 32)))
			(if (i32.ne (local.get $byte) (i32.const 32)) (then
				(br_if $done (i32.eqz (i32.and (i32.shr_u (i32.const 0x2600) (local.get $byte)) (i32.const 1))))))
			(local.set $p (i32.add (local.get $p) (i32.const 1)))
			(br $next)))
	(local.get $p))

;; Whether a byte goes on with a character of UTF-8.
(func $json_goes_on (inline) (param $byte i32) (result i32)
	(i32.eq (i32.and (local.get $byte) (i32.const 0xc0)) (i32.const 0x80)))

;; The place behind the characters from $p on that have more than one byte, or -1.
(func $json_wide_chars (param $p i32) (result i32)
	(local $first i32) (local $second i32)
	(loop $next
		(local.set $first (i32.load8_u (local.get $p)))
		(local.set $second (i32.load8_u offset=1 (local.get $p)))
		(if (i32.lt_u (local.get $first) (i32.const 0xc2)) (then (return (i32.const -1))))
		(if (i32.gt_u (local.get $first) (i32.const 0xf4)) (then (return (i32.const -1))))
		(if (i32.eqz (call $json_goes_on (local.get $second))) (then (return (i32.const -1))))
		(if (i32.ge_u (local.get $first) (i32.const 0xe0)) (then
			(if (i32.eqz (call $json_goes_on (i32.load8_u offset=2 (local.get $p)))) (then (return (i32.const -1))))
			(if (i32.ge_u (local.get $first) (i32.const 0xf0)) (then
				(if (i32.eqz (call $json_goes_on (i32.load8_u offset=3 (local.get $p)))) (then (return (i32.const -1))))
				(if (i32.and (i32.eq (local.get $first) (i32.const 0xf0)) (i32.lt_u (local.get $second) (i32.const 0x90))) (then (return (i32.const -1))))
				(if (i32.and (i32.eq (local.get $first) (i32.const 0xf4)) (i32.ge_u (local.get $second) (i32.const 0x90))) (then (return (i32.const -1))))
				(local.set $p (i32.add (local.get $p) (i32.const 1)))) (else
				(if (i32.and (i32.eq (local.get $first) (i32.const 0xe0)) (i32.lt_u (local.get $second) (i32.const 0xa0))) (then (return (i32.const -1))))
				(if (i32.and (i32.eq (local.get $first) (i32.const 0xed)) (i32.ge_u (local.get $second) (i32.const 0xa0))) (then (return (i32.const -1))))))
			(local.set $p (i32.add (local.get $p) (i32.const 1)))))
		(local.set $p (i32.add (local.get $p) (i32.const 2)))
		(br_if $next (i32.gt_u (i32.load8_u (local.get $p)) (i32.const 127))))
	(local.get $p))

;; Whether the four bytes at $p are the hexadecimal number of a character, and not of half of one.
(func $json_code (param $p i32) (result i32)
	(local $byte i32) (local $code i32) (local $stop i32)
	(local.set $stop (i32.add (local.get $p) (i32.const 4)))
	(loop $next
		(local.set $byte (i32.sub (i32.load8_u (local.get $p)) (i32.const 48)))
		(if (i32.gt_u (local.get $byte) (i32.const 9)) (then
			(local.set $byte (i32.add (i32.sub (i32.or (local.get $byte) (i32.const 32)) (i32.const 49)) (i32.const 10)))
			(if (i32.gt_u (i32.sub (local.get $byte) (i32.const 10)) (i32.const 5)) (then (return (i32.const 0))))))
		(local.set $code (i32.or (i32.shl (local.get $code) (i32.const 4)) (local.get $byte)))
		(local.set $p (i32.add (local.get $p) (i32.const 1)))
		(br_if $next (i32.ne (local.get $p) (local.get $stop))))
	(i32.ne (i32.and (local.get $code) (i32.const 0xf800)) (i32.const 0xd800)))

;; The bytes of the 16 at $p, as bits, that are not simply part of a string: quotation marks, backslashes and all outside of ASCII, which,
;; seen with a sign, are less than a space.
(func $json_stops (inline) (param $p i32) (result i32)
	(local $bytes v128)
	(local.set $bytes (v128.load (local.get $p)))
	(i8x16.bitmask (v128.or
		(i8x16.lt_s (local.get $bytes) (i8x16.splat (i32.const 32)))
		(v128.or (i8x16.eq (local.get $bytes) (i8x16.splat (i32.const 34))) (i8x16.eq (local.get $bytes) (i8x16.splat (i32.const 92)))))))

;; The place behind the string that $p is in.
(func $json_string (param $p i32) (param $end i32) (result i32)
	(local $stops i32) (local $byte i32)
	(i32.store (i32.const 0) (i32.const 0))
	(loop $next
		(local.set $stops (call $json_stops (local.get $p)))
		(if (i32.eqz (local.get $stops)) (then
			(local.set $p (i32.add (local.get $p) (i32.const 16)))
			(br $next)))
		(local.set $p (i32.add (local.get $p) (i32.ctz (local.get $stops))))
		(local.set $byte (i32.load8_u (local.get $p)))
		(if (i32.eq (local.get $byte) (i32.const 34)) (then (return (i32.add (local.get $p) (i32.const 1)))))
		(if (i32.or (i32.lt_u (local.get $byte) (i32.const 32)) (i32.ge_u (local.get $p) (local.get $end))) (then (return (i32.const -1))))
		(if (i32.eq (local.get $byte) (i32.const 92)) (then
			(i32.store (i32.const 0) (i32.const 1))
			(local.set $byte (i32.load8_u offset=1 (local.get $p)))
			(local.set $p (i32.add (local.get $p) (i32.const 2)))
			(if (i32.eq (local.get $byte) (i32.const 117)) (then
				(if (i32.eqz (call $json_code (local.get $p))) (then (return (i32.const -2))))
				(local.set $p (i32.add (local.get $p) (i32.const 4)))
				(br $next)))
			;; " / \ and then b f n r t
			(br_if $next (i32.or (i32.eq (local.get $byte) (i32.const 34)) (i32.or (i32.eq (local.get $byte) (i32.const 47)) (i32.eq (local.get $byte) (i32.const 92)))))
			(if (i32.eq (i32.and (local.get $byte) (i32.const 0xe0)) (i32.const 0x60)) (then
				(br_if $next (i32.and (i32.shr_u (i32.const 0x144044) (i32.and (local.get $byte) (i32.const 31))) (i32.const 1)))))
			(return (i32.const -1))))
		(local.set $p (call $json_wide_chars (local.get $p)))
		(br_if $next (i32.ge_s (local.get $p) (i32.const 0))))
	(i32.const -1))

;; The place behind the digits from $p on.
(func $json_digits (inline) (param $p i32) (result i32)
	(loop $next
		(if (i32.le_u (i32.sub (i32.load8_u (local.get $p)) (i32.const 48)) (i32.const 9)) (then
			(local.set $p (i32.add (local.get $p) (i32.const 1)))
			(br $next))))
	(local.get $p))

;; The place behind what comes after the whole part of a number, which begins at $start. A number that may be too large for a double is left
;; to the parser.
(func $json_fraction (inline) (param $p i32) (param $start i32) (result i32)
	(local $first i32) (local $byte i32)
	(if (i32.eq (i32.load8_u (local.get $p)) (i32.const 46)) (then
		(local.set $first (i32.add (local.get $p) (i32.const 1)))
		(local.set $p (call $json_digits (local.get $first)))
		(if (i32.eq (local.get $p) (local.get $first)) (then (return (i32.const -1))))))
	(if (i32.eq (i32.or (i32.load8_u (local.get $p)) (i32.const 32)) (i32.const 101)) (then
		(local.set $byte (i32.load8_u offset=1 (local.get $p)))
		(local.set $first (i32.add (local.get $p) (i32.add (i32.const 1) (i32.or (i32.eq (local.get $byte) (i32.const 43)) (i32.eq (local.get $byte) (i32.const 45))))))
		(local.set $p (call $json_digits (local.get $first)))
		(if (i32.eq (local.get $p) (local.get $first)) (then (return (i32.const -1))))
		(if (i32.gt_u (i32.sub (local.get $p) (local.get $first)) (i32.const 2)) (then (return (i32.const -2))))))
	(select (i32.const -2) (local.get $p) (i32.gt_u (i32.sub (local.get $p) (local.get $start)) (i32.const 200))))

;; Whether two pieces of memory are the same.
(func $json_same (inline) (param $a i32) (param $b i32) (param $size i32) (result i32)
	(block $done
		(loop $next
			(br_if $done (i32.eqz (local.get $size)))
			(local.set $size (i32.sub (local.get $size) (i32.const 1)))
			(if (i32.ne (i32.load8_u (i32.add (local.get $a) (local.get $size))) (i32.load8_u (i32.add (local.get $b) (local.get $size)))) (then
				(return (i32.const 0))))
			(br $next)))
	(i32.const 1))

;; Writes down what is from $start to $p, and gives its kind. $hasSlash is whether it is a string with a backslash.
(func $json_note (inline) (param $start i32) (param $p i32) (param $o i32) (param $chars i32) (param $hasSlash i32) (result i32)
	(local $byte i32) (local $place i32) (local $digit i32) (local $number i64)
	(i32.store offset=4 (local.get $o) (i32.sub (local.get $start) (local.get $chars)))
	(i32.store offset=8 (local.get $o) (i32.sub (local.get $p) (local.get $chars)))
	(local.set $byte (i32.load8_u (local.get $start)))
	(if (i32.eq (local.get $byte) (i32.const 34)) (then (return (select (i32.const 22) (i32.const 6) (local.get $hasSlash)))))
	(if (i32.eq (local.get $byte) (i32.const 110)) (then (return (i32.const 0))))
	(if (i32.eq (local.get $byte) (i32.const 102)) (then (return (i32.const 1))))
	(if (i32.eq (local.get $byte) (i32.const 116)) (then (return (i32.const 2))))
	(if (i32.eq (local.get $byte) (i32.const 91)) (then (return (i32.const 7))))
	(if (i32.eq (local.get $byte) (i32.const 123)) (then (return (i32.const 8))))
	(local.set $place (i32.add (local.get $start) (i32.eq (local.get $byte) (i32.const 45))))
	(loop $next
		(local.set $digit (i32.sub (i32.load8_u (local.get $place)) (i32.const 48)))
		(if (i32.gt_u (local.get $digit) (i32.const 9)) (then (return (i32.const 5))))
		(local.set $number (i64.add (i64.mul (local.get $number) (i64.const 10)) (i64.extend_i32_u (local.get $digit))))
		(local.set $place (i32.add (local.get $place) (i32.const 1)))
		(br_if $next (i32.lt_u (local.get $place) (local.get $p))))
	(if (i32.eq (local.get $byte) (i32.const 45)) (then (local.set $number (i64.sub (i64.const 0) (local.get $number)))))
	(i64.store offset=16 (local.get $o) (local.get $number))
	(i32.const 3))

;; Finds the value of one text. The steps at $path are 8 bytes each: place and size of a name, or a position that counts from 0 and then -1.
;; $o gets 24 bytes: the kind of the value, which may also be a string with a backslash (22), nothing (-1), or for the parser in JavaScript
;; (-2); the places where it starts and ends; and 16 bytes behind the kind a whole number.
(func $json_find_one (param $p i32) (param $end i32) (param $path i32) (param $steps i32) (param $o i32) (param $chars i32) (result i32)
	(local $byte i32) (local $stops i32) (local $first i32) (local $hasSlash i32)
	;; The bracket of the innermost list or object, and how many there are around the place.
	(local $list i32) (local $depth i32)
	;; How deep the list is that has the next step, and which of its members comes; and how deep the wanted value is as long as it lasts.
	(local $searched i32) (local $index i32) (local $noted i32)
	;; Whether a name has to come, and whether the next value is the one that the last step leads to.
	(local $isName i32) (local $isNext i32)
	(local $start i32) (local $kind i32)
	(local.set $kind (i32.const -1))
	(local.set $searched (i32.const -1))
	(local.set $noted (i32.const -1))
	(local.set $isNext (i32.const 1))
	(local.set $p (call $json_space (local.get $p) (local.get $end)))
	(if (i32.ge_u (local.get $p) (local.get $end)) (then (return (i32.const -1))))
	(local.set $byte (i32.load8_u (local.get $p)))
	;; A mark of UTF-8 may stand before the text, and only a number without anything around it does not show where it ends.
	(if (i32.or (i32.eq (local.get $byte) (i32.const 0xef)) (i32.le_u (i32.sub (local.get $byte) (i32.const 45)) (i32.const 12))) (then
		(return (i32.const -2))))
	(loop $value
		(block $behind
			(local.set $byte (i32.load8_u (local.get $p)))
			(if (i32.lt_u (local.get $byte) (i32.const 33)) (then
				(local.set $p (call $json_space (local.get $p) (local.get $end)))
				(local.set $byte (i32.load8_u (local.get $p)))))
			(block $string
				(if (local.get $isName) (then
					(br_if $string (i32.eq (local.get $byte) (i32.const 34)))
					(return (i32.const -1))))
				(if (local.get $isNext) (then
					(if (local.get $steps) (then
						;; Names are only in objects, positions also in arrays.
						(if (i32.ne (local.get $byte) (i32.const 123)) (then
							(local.set $isNext (i32.and (i32.eq (local.get $byte) (i32.const 91)) (i32.lt_s (i32.load offset=4 (local.get $path)) (i32.const 0))))))) (else
						(local.set $start (local.get $p))
						(local.set $noted (local.get $depth))
						(local.set $isNext (i32.const 0))))))
				(br_if $string (i32.eq (local.get $byte) (i32.const 34)))
				;; [ and { differ in one bit.
				(if (i32.eq (i32.and (local.get $byte) (i32.const 0xdf)) (i32.const 0x5b)) (then
					(if (i32.ge_u (local.get $p) (local.get $end)) (then (return (i32.const -1))))
					(if (i32.gt_u (local.get $depth) (i32.const 1000)) (then (return (i32.const -2))))
					(local.set $p (i32.add (local.get $p) (i32.const 1)))
					(if (i32.lt_u (i32.load8_u (local.get $p)) (i32.const 33)) (then (local.set $p (call $json_space (local.get $p) (local.get $end)))))
					(if (i32.eq (i32.load8_u (local.get $p)) (i32.add (local.get $byte) (i32.const 2))) (then
						(local.set $p (i32.add (local.get $p) (i32.const 1)))
						(local.set $isNext (i32.const 0))
						(br $behind)))
					(i32.store8 offset=16 (local.get $depth) (local.get $list))
					(local.set $list (local.get $byte))
					(local.set $depth (i32.add (local.get $depth) (i32.const 1)))
					(local.set $isName (i32.eq (local.get $byte) (i32.const 123)))
					(if (local.get $isNext) (then
						(local.set $isNext (i32.const 0))
						(local.set $searched (local.get $depth))
						(local.set $index (i32.const 0))
						(if (i32.eqz (i32.or (local.get $isName) (i32.load (local.get $path)))) (then
							(local.set $isNext (i32.const 1))
							(local.set $searched (i32.const -1))
							(local.set $path (i32.add (local.get $path) (i32.const 8)))
							(local.set $steps (i32.sub (local.get $steps) (i32.const 1)))))))
					(br $value)))
				(if (i32.lt_u (local.get $byte) (i32.const 58)) (then
					(local.set $first (i32.add (local.get $p) (i32.eq (local.get $byte) (i32.const 45))))
					(local.set $p (call $json_digits (local.get $first)))
					(local.set $stops (i32.sub (local.get $p) (local.get $first)))
					(if (i32.eqz (local.get $stops)) (then (return (i32.const -1))))
					(if (i32.and (i32.eq (i32.load8_u (local.get $first)) (i32.const 48)) (i32.gt_u (local.get $stops) (i32.const 1))) (then (return (i32.const -1))))
					(local.set $byte (i32.load8_u (local.get $p)))
					(if (i32.or (i32.eq (local.get $byte) (i32.const 46)) (i32.eq (i32.or (local.get $byte) (i32.const 32)) (i32.const 101))) (then
						(local.set $p (call $json_fraction (local.get $p) (local.get $first)))
						(br_if $behind (i32.ge_s (local.get $p) (i32.const 0)))
						(return (local.get $p))))
					(br_if $behind (i32.lt_u (local.get $stops) (i32.const 19)))
					(return (i32.const -2))))
				(local.set $stops (i32.load (local.get $p)))
				(local.set $p (i32.add (local.get $p) (i32.const 4)))
				;; true, null, and false from its second letter on
				(br_if $behind (i32.or (i32.eq (local.get $stops) (i32.const 0x65757274)) (i32.eq (local.get $stops) (i32.const 0x6c6c756e))))
				(local.set $p (i32.add (local.get $p) (i32.const 1)))
				(br_if $behind (i32.and (i32.eq (local.get $byte) (i32.const 102)) (i32.eq (i32.load (i32.sub (local.get $p) (i32.const 4))) (i32.const 0x65736c61))))
				(return (i32.const -1)))
			(local.set $first (i32.add (local.get $p) (i32.const 1)))
			(local.set $p (i32.add (local.get $first) (i32.ctz (i32.or (call $json_stops (local.get $first)) (i32.const 0x10000)))))
			(local.set $hasSlash (i32.const 0))
			(if (i32.eq (i32.load8_u (local.get $p)) (i32.const 34)) (then
				(local.set $p (i32.add (local.get $p) (i32.const 1)))) (else
				(local.set $p (call $json_string (local.get $p) (local.get $end)))
				(if (i32.lt_s (local.get $p) (i32.const 0)) (then (return (local.get $p))))
				(local.set $hasSlash (i32.load (i32.const 0)))))
			(br_if $behind (i32.eqz (local.get $isName)))
			(local.set $isName (i32.const 0))
			(local.set $stops (i32.sub (i32.sub (local.get $p) (i32.const 1)) (local.get $first)))
			(if (i32.lt_u (i32.load8_u (local.get $p)) (i32.const 33)) (then (local.set $p (call $json_space (local.get $p) (local.get $end)))))
			(if (i32.ne (i32.load8_u (local.get $p)) (i32.const 58)) (then (return (i32.const -1))))
			(local.set $p (i32.add (local.get $p) (i32.const 1)))
			(if (i32.eq (local.get $depth) (local.get $searched)) (then
				(local.set $byte (i32.load offset=4 (local.get $path)))
				(if (i32.lt_s (local.get $byte) (i32.const 0)) (then
					(local.set $isNext (i32.eq (local.get $index) (i32.load (local.get $path))))
					(local.set $index (i32.add (local.get $index) (i32.const 1)))) (else
					;; A name with a backslash may be the wanted one in another form.
					(if (local.get $hasSlash) (then (return (i32.const -2))))
					(if (i32.eq (local.get $stops) (local.get $byte)) (then
						(local.set $isNext (call $json_same (local.get $first) (i32.load (local.get $path)) (local.get $byte)))))))
				(if (local.get $isNext) (then
					(local.set $searched (i32.const -1))
					(local.set $path (i32.add (local.get $path) (i32.const 8)))
					(local.set $steps (i32.sub (local.get $steps) (i32.const 1)))))))
			(br $value))
		(loop $close
			(if (i32.eq (local.get $depth) (local.get $noted)) (then
				(local.set $noted (i32.const -1))
				(local.set $kind (call $json_note (local.get $start) (local.get $p) (local.get $o) (local.get $chars) (local.get $hasSlash)))))
			(if (i32.eqz (local.get $depth)) (then
				(return (select (local.get $kind) (i32.const -1) (i32.eq (call $json_space (local.get $p) (local.get $end)) (local.get $end))))))
			(local.set $byte (i32.load8_u (local.get $p)))
			(if (i32.lt_u (local.get $byte) (i32.const 33)) (then
				(local.set $p (call $json_space (local.get $p) (local.get $end)))
				(local.set $byte (i32.load8_u (local.get $p)))))
			(local.set $p (i32.add (local.get $p) (i32.const 1)))
			(if (i32.eq (local.get $byte) (i32.const 44)) (then
				(if (i32.gt_u (local.get $p) (local.get $end)) (then (return (i32.const -1))))
				(local.set $isName (i32.eq (local.get $list) (i32.const 123)))
				(if (i32.and (i32.eq (local.get $depth) (local.get $searched)) (i32.eqz (local.get $isName))) (then
					(local.set $index (i32.add (local.get $index) (i32.const 1)))
					(if (i32.eq (local.get $index) (i32.load (local.get $path))) (then
						(local.set $isNext (i32.const 1))
						(local.set $searched (i32.const -1))
						(local.set $path (i32.add (local.get $path) (i32.const 8)))
						(local.set $steps (i32.sub (local.get $steps) (i32.const 1)))))))
				(br $value)))
			;; The closing brackets come two places behind the opening ones.
			(if (i32.ne (local.get $byte) (i32.add (local.get $list) (i32.const 2))) (then (return (i32.const -1))))
			(if (i32.eq (local.get $depth) (local.get $searched)) (then (local.set $searched (i32.const -1))))
			(local.set $depth (i32.sub (local.get $depth) (i32.const 1)))
			(local.set $list (i32.load8_u offset=16 (local.get $depth)))
			(br $close)))
	(unreachable))

;; Does this for $count texts, whose places are at $offsets and counted from $chars, as those in the results are. Behind the last text there
;; have to be 16 zeros.
(func $json_find (export "json_find") (param $offsets i32) (param $count i32) (param $chars i32) (param $path i32) (param $steps i32) (param $o i32)
	(local $last i32) (local $start i32) (local $end i32)
	(local.set $last (i32.add (local.get $offsets) (i32.shl (local.get $count) (i32.const 2))))
	(local.set $end (i32.add (local.get $chars) (i32.load (local.get $offsets))))
	(block $done
		(loop $next
			(br_if $done (i32.eq (local.get $offsets) (local.get $last)))
			(local.set $offsets (i32.add (local.get $offsets) (i32.const 4)))
			(local.set $start (local.get $end))
			(local.set $end (i32.add (local.get $chars) (i32.load (local.get $offsets))))
			(i32.store (local.get $o) (call $json_find_one (local.get $start) (local.get $end) (local.get $path) (local.get $steps) (local.get $o) (local.get $chars)))
			(local.set $o (i32.add (local.get $o) (i32.const 24)))
			(br $next))))
