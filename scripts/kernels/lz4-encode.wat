;; Compresses the bytes in [$start, $end) to an LZ4 block at $o and gives its end. The bytes are the same as those of the function in
;; src/common/compression/lz4.ts. $table has room for 32 KB, the places of 4 or 5 bytes by their hash. Up to 16 bytes behind the block may
;; be written to, and as many behind $end are read.
(func $lz4_encode (export "lz4_encode") (param $start i32) (param $end i32) (param $table i32) (param $o i32) (result i32)
	(local $small i32) (local $limit i32) (local $match_limit i32) (local $p i32) (local $m i32) (local $slot i32) (local $anchor i32)
	(local $tries i32) (local $next i32) (local $stop i32)
	(local.set $anchor (local.get $start))
	(block $search
		(br_if $search (i32.le_u (i32.sub (local.get $end) (local.get $start)) (i32.const 12)))
		(memory.fill (local.get $table) (i32.const 0) (i32.const 32768))
		(local.set $small (i32.lt_u (i32.sub (local.get $end) (local.get $start)) (i32.const 65547)))
		(local.set $limit (i32.sub (local.get $end) (i32.const 11)))
		(local.set $match_limit (i32.sub (local.get $end) (i32.const 5)))
		(local.set $p (i32.add (local.get $start) (i32.const 1)))
		(loop $sequences
			;; Bytes without matches are skipped faster and faster.
			(local.set $tries (i32.const 64))
			(local.set $next (i32.add (local.get $p) (i32.const 1)))
			(loop $skip
				(br_if $search (i32.gt_u (local.get $next) (local.get $limit)))
				(local.set $slot (call $lz4_slot (local.get $p) (local.get $table) (local.get $small)))
				(local.set $m (i32.add (local.get $start) (i32.load (local.get $slot))))
				(i32.store (local.get $slot) (i32.sub (local.get $p) (local.get $start)))
				(if (i32.or
						(i32.ne (i32.load (local.get $m)) (i32.load (local.get $p)))
						(i32.gt_u (i32.sub (local.get $p) (local.get $m)) (i32.const 65535))) (then
					(local.set $p (local.get $next))
					(local.set $next (i32.add (local.get $next) (i32.shr_u (local.get $tries) (i32.const 6))))
					(local.set $tries (i32.add (local.get $tries) (i32.const 1)))
					(br $skip))))
			;; The match may start earlier.
			(block $first
				(loop $back
					(br_if $first (i32.le_u (local.get $p) (local.get $anchor)))
					(br_if $first (i32.le_u (local.get $m) (local.get $start)))
					(br_if $first (i32.ne
						(i32.load8_u (i32.sub (local.get $p) (i32.const 1)))
						(i32.load8_u (i32.sub (local.get $m) (i32.const 1)))))
					(local.set $p (i32.sub (local.get $p) (i32.const 1)))
					(local.set $m (i32.sub (local.get $m) (i32.const 1)))
					(br $back)))
			(loop $match
				(local.set $stop (call $lz4_match_end
					(i32.add (local.get $p) (i32.const 4)) (i32.add (local.get $m) (i32.const 4)) (local.get $match_limit)))
				(local.set $o (call $lz4_sequence (local.get $anchor) (i32.sub (local.get $p) (local.get $anchor))
					(i32.sub (local.get $p) (local.get $m)) (i32.sub (local.get $stop) (local.get $p)) (local.get $o)))
				(local.set $p (local.get $stop))
				(local.set $anchor (local.get $stop))
				(br_if $search (i32.ge_u (local.get $p) (local.get $limit)))
				(i32.store
					(call $lz4_slot (i32.sub (local.get $p) (i32.const 2)) (local.get $table) (local.get $small))
					(i32.sub (i32.sub (local.get $p) (i32.const 2)) (local.get $start)))
				;; The next match may follow at once.
				(local.set $slot (call $lz4_slot (local.get $p) (local.get $table) (local.get $small)))
				(local.set $m (i32.add (local.get $start) (i32.load (local.get $slot))))
				(i32.store (local.get $slot) (i32.sub (local.get $p) (local.get $start)))
				(br_if $match (i32.and
					(i32.eq (i32.load (local.get $m)) (i32.load (local.get $p)))
					(i32.le_u (i32.sub (local.get $p) (local.get $m)) (i32.const 65535)))))
			(local.set $p (i32.add (local.get $p) (i32.const 1)))
			(br $sequences)))
	(call $lz4_sequence (local.get $anchor) (i32.sub (local.get $end) (local.get $anchor)) (i32.const 0) (i32.const 0) (local.get $o)))

;; The place in the table for the bytes at $p: 4 of them for small blocks, else 5.
(func $lz4_slot (inline) (param $p i32) (param $table i32) (param $small i32) (result i32)
	(if (local.get $small) (then (return (i32.add (local.get $table) (i32.shl
		(i32.shr_u (i32.mul (i32.load (local.get $p)) (i32.const 0x9e3779b1)) (i32.const 19))
		(i32.const 2))))))
	(i32.add (local.get $table) (i32.shl
		(i32.wrap_i64 (i64.shr_u
			(i64.mul (i64.shl (i64.load (local.get $p)) (i64.const 24)) (i64.const 889523592379))
			(i64.const 52)))
		(i32.const 2))))

;; The end of the bytes from $p that are the same as those from $m.
(func $lz4_match_end (inline) (param $p i32) (param $m i32) (param $limit i32) (result i32)
	(local $different i64)
	(block $slow
		(loop $words
			(br_if $slow (i32.gt_u (i32.add (local.get $p) (i32.const 8)) (local.get $limit)))
			(local.set $different (i64.xor (i64.load (local.get $p)) (i64.load (local.get $m))))
			(if (i64.ne (local.get $different) (i64.const 0)) (then
				(return (i32.add (local.get $p) (i32.shr_u (i32.wrap_i64 (i64.ctz (local.get $different))) (i32.const 3))))))
			(local.set $p (i32.add (local.get $p) (i32.const 8)))
			(local.set $m (i32.add (local.get $m) (i32.const 8)))
			(br $words)))
	(block $done
		(loop $bytes
			(br_if $done (i32.ge_u (local.get $p) (local.get $limit)))
			(br_if $done (i32.ne (i32.load8_u (local.get $p)) (i32.load8_u (local.get $m))))
			(local.set $p (i32.add (local.get $p) (i32.const 1)))
			(local.set $m (i32.add (local.get $m) (i32.const 1)))
			(br $bytes)))
	(local.get $p))

;; Writes bytes as they are and then a match, which is left out at the end of a block (length 0). Gives the place behind it.
(func $lz4_sequence (inline) (param $from i32) (param $literals i32) (param $distance i32) (param $length i32) (param $o i32) (result i32)
	(local $extra i32) (local $stop i32)
	(local.set $extra (select (i32.sub (local.get $length) (i32.const 4)) (i32.const 0) (local.get $length)))
	(i32.store8 (local.get $o) (i32.or
		(i32.shl (select (local.get $literals) (i32.const 15) (i32.lt_u (local.get $literals) (i32.const 15))) (i32.const 4))
		(select (local.get $extra) (i32.const 15) (i32.lt_u (local.get $extra) (i32.const 15)))))
	(local.set $o (i32.add (local.get $o) (i32.const 1)))
	(if (i32.ge_u (local.get $literals) (i32.const 15)) (then
		(local.set $o (call $lz4_length (local.get $o) (i32.sub (local.get $literals) (i32.const 15))))))
	(local.set $stop (i32.add (local.get $o) (local.get $literals)))
	(loop $copy
		(v128.store (local.get $o) (v128.load (local.get $from)))
		(local.set $o (i32.add (local.get $o) (i32.const 16)))
		(local.set $from (i32.add (local.get $from) (i32.const 16)))
		(br_if $copy (i32.lt_u (local.get $o) (local.get $stop))))
	(if (i32.eqz (local.get $length)) (then (return (local.get $stop))))
	(i32.store16 (local.get $stop) (local.get $distance))
	(local.set $o (i32.add (local.get $stop) (i32.const 2)))
	(if (i32.ge_u (local.get $extra) (i32.const 15)) (then
		(return (call $lz4_length (local.get $o) (i32.sub (local.get $extra) (i32.const 15))))))
	(local.get $o))

(func $lz4_length (param $o i32) (param $length i32) (result i32)
	(block $done
		(loop $next
			(br_if $done (i32.lt_u (local.get $length) (i32.const 255)))
			(i32.store8 (local.get $o) (i32.const 255))
			(local.set $o (i32.add (local.get $o) (i32.const 1)))
			(local.set $length (i32.sub (local.get $length) (i32.const 255)))
			(br $next)))
	(i32.store8 (local.get $o) (local.get $length))
	(i32.add (local.get $o) (i32.const 1)))
