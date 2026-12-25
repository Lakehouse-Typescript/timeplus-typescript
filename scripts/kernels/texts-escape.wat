;; Writes $count texts one behind the other to $o, with other texts in the place of some bytes. $offsets has the start of each text and then
;; the end of the last, counted from $chars. Only bytes below $low and the four in $marks are looked at; for each of the 256 bytes $rules has
;; 8 bytes: the length of the text to write, or 0 if the byte stays, and that text. U+2028 and U+2029 become \u2028 and \u2029 if 0xe2 is
;; among the marks. The end of each text goes to $ends, counted from the first $o, and the last one is the result. Up to 16 bytes behind the
;; output may be written to, and as many behind the texts are read.
(func $texts_escape (export "texts_escape") (param $offsets i32) (param $count i32) (param $chars i32) (param $rules i32) (param $low i32) (param $marks i32) (param $ends i32) (param $o i32) (result i32)
	(local $first i32) (local $last i32) (local $from i32) (local $stop i32) (local $clean i32) (local $byte i32) (local $rule i64)
	(local $few v128) (local $a v128) (local $b v128) (local $c v128) (local $d v128) (local $bytes v128)
	(local.set $few (i8x16.splat (local.get $low)))
	(local.set $a (i8x16.splat (local.get $marks)))
	(local.set $b (i8x16.splat (i32.shr_u (local.get $marks) (i32.const 8))))
	(local.set $c (i8x16.splat (i32.shr_u (local.get $marks) (i32.const 16))))
	(local.set $d (i8x16.splat (i32.shr_u (local.get $marks) (i32.const 24))))
	(local.set $first (local.get $o))
	(local.set $last (i32.add (local.get $offsets) (i32.shl (local.get $count) (i32.const 2))))
	(block $done
		(loop $next
			(br_if $done (i32.ge_u (local.get $offsets) (local.get $last)))
			(local.set $from (i32.add (local.get $chars) (i32.load (local.get $offsets))))
			(local.set $stop (i32.add (local.get $chars) (i32.load offset=4 (local.get $offsets))))
			(block $over
				(loop $more
					(br_if $over (i32.ge_u (local.get $from) (local.get $stop)))
					(local.set $bytes (v128.load (local.get $from)))
					(v128.store (local.get $o) (local.get $bytes))
					(local.set $clean (i32.ctz (i32.or (i32.const 0x10000) (i8x16.bitmask (v128.or
						(v128.or
							(v128.or (i8x16.eq (local.get $bytes) (local.get $a)) (i8x16.eq (local.get $bytes) (local.get $b)))
							(v128.or (i8x16.eq (local.get $bytes) (local.get $c)) (i8x16.eq (local.get $bytes) (local.get $d))))
						(i8x16.lt_u (local.get $bytes) (local.get $few)))))))
					(if (i32.ge_u (local.get $clean) (i32.sub (local.get $stop) (local.get $from))) (then
						(local.set $o (i32.add (local.get $o) (i32.sub (local.get $stop) (local.get $from))))
						(br $over)))
					(local.set $from (i32.add (local.get $from) (local.get $clean)))
					(local.set $o (i32.add (local.get $o) (local.get $clean)))
					(br_if $more (i32.eq (local.get $clean) (i32.const 16)))
					(local.set $byte (i32.load8_u (local.get $from)))
					(local.set $rule (i64.load (i32.add (local.get $rules) (i32.shl (local.get $byte) (i32.const 3)))))
					(local.set $clean (i32.and (i32.wrap_i64 (local.get $rule)) (i32.const 255)))
					(local.set $from (i32.add (local.get $from) (i32.const 1)))
					(if (local.get $clean) (then
						(i64.store (local.get $o) (i64.shr_u (local.get $rule) (i64.const 8)))
						(local.set $o (i32.add (local.get $o) (local.get $clean)))
						(br $more)))
					(if (i32.and
							(i32.eq (local.get $byte) (i32.const 0xe2))
							(i32.lt_u (i32.add (local.get $from) (i32.const 1)) (local.get $stop))) (then
						(local.set $clean (i32.load16_u (local.get $from)))
						(if (i32.or (i32.eq (local.get $clean) (i32.const 0xa880)) (i32.eq (local.get $clean) (i32.const 0xa980))) (then
							;; "\u202" and then 8 or 9
							(i64.store (local.get $o) (i64.or
								(i64.const 0x323032755c)
								(i64.shl
									(i64.extend_i32_u (i32.sub (i32.shr_u (local.get $clean) (i32.const 8)) (i32.const 0x70)))
									(i64.const 40))))
							(local.set $o (i32.add (local.get $o) (i32.const 6)))
							(local.set $from (i32.add (local.get $from) (i32.const 2)))
							(br $more)))))
					(i32.store8 (local.get $o) (local.get $byte))
					(local.set $o (i32.add (local.get $o) (i32.const 1)))
					(br $more)))
			(i32.store (local.get $ends) (i32.sub (local.get $o) (local.get $first)))
			(local.set $ends (i32.add (local.get $ends) (i32.const 4)))
			(local.set $offsets (i32.add (local.get $offsets) (i32.const 4)))
			(br $next)))
	(i32.sub (local.get $o) (local.get $first)))
