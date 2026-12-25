;; The first of $count texts that does not come after another one, which has $size bytes at $text, or $count if all do. $offsets has the
;; start of each text and then the end of the last, counted from $chars. With -1 as $direction the order is the other way round. Up to 16
;; bytes behind all texts are read.
(func $texts_search (export "texts_search") (param $offsets i32) (param $count i32) (param $chars i32) (param $text i32) (param $size i32) (param $direction i32) (result i32)
	(local $first i32) (local $last i32) (local $start i32) (local $length i32) (local $shorter i32) (local $at i32) (local $same i32)
	(local $head v128)
	(local.set $first (local.get $offsets))
	(local.set $last (i32.add (local.get $offsets) (i32.shl (local.get $count) (i32.const 2))))
	(local.set $head (v128.load (local.get $text)))
	(block $done
		(loop $next
			(br_if $done (i32.ge_u (local.get $offsets) (local.get $last)))
			(local.set $start (i32.load (local.get $offsets)))
			(local.set $length (i32.sub (i32.load offset=4 (local.get $offsets)) (local.get $start)))
			(local.set $start (i32.add (local.get $chars) (local.get $start)))
			(local.set $shorter (select (local.get $length) (local.get $size) (i32.lt_u (local.get $length) (local.get $size))))
			(local.set $at (i32.const 0))
			(local.set $same (i8x16.bitmask (i8x16.eq (v128.load (local.get $start)) (local.get $head))))
			(block $differs
				(loop $more
					(br_if $differs (i32.ne (local.get $same) (i32.const 0xffff)))
					(local.set $at (i32.add (local.get $at) (i32.const 16)))
					(br_if $differs (i32.ge_u (local.get $at) (local.get $shorter)))
					(local.set $same (i8x16.bitmask (i8x16.eq
						(v128.load (i32.add (local.get $start) (local.get $at)))
						(v128.load (i32.add (local.get $text) (local.get $at))))))
					(br $more)))
			(if (i32.ne (local.get $same) (i32.const 0xffff)) (then
				(local.set $at (i32.add (local.get $at) (i32.ctz (i32.xor (local.get $same) (i32.const 0xffff)))))))
			(if (i32.lt_u (local.get $at) (local.get $shorter)) (then
				(local.set $length (i32.load8_u (i32.add (local.get $start) (local.get $at))))
				(local.set $shorter (i32.load8_u (i32.add (local.get $text) (local.get $at))))) (else
				(local.set $shorter (local.get $size))))
			(br_if $done (i32.le_s (i32.mul (i32.sub (local.get $length) (local.get $shorter)) (local.get $direction)) (i32.const 0)))
			(local.set $offsets (i32.add (local.get $offsets) (i32.const 4)))
			(br $next)))
	(i32.shr_u (i32.sub (local.get $offsets) (local.get $first)) (i32.const 2)))
