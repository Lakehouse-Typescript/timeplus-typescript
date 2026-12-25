;; The eight digits of a number below 10^8 as bytes 0 to 9, the first digit in the lowest byte. Halves, then quarters and then single
;; digits are taken apart at the same time.
(func $eight_digits (param $n i64) (result i64)
	(local $part i64)
	(local.set $part (i64.div_u (local.get $n) (i64.const 10000)))
	(local.set $n (i64.or
		(local.get $part)
		(i64.shl (i64.sub (local.get $n) (i64.mul (local.get $part) (i64.const 10000))) (i64.const 32))))
	(local.set $part (i64.and
		(i64.shr_u (i64.mul (local.get $n) (i64.const 10486)) (i64.const 20))
		(i64.const 0x0000007f0000007f)))
	(local.set $n (i64.or
		(local.get $part)
		(i64.shl (i64.sub (local.get $n) (i64.mul (local.get $part) (i64.const 100))) (i64.const 16))))
	(local.set $part (i64.and
		(i64.shr_u (i64.mul (local.get $n) (i64.const 103)) (i64.const 10))
		(i64.const 0x000f000f000f000f)))
	(i64.or
		(local.get $part)
		(i64.shl (i64.sub (local.get $n) (i64.mul (local.get $part) (i64.const 10))) (i64.const 8))))

;; Writes a number without a sign and gives the end of its text. Up to 8 bytes behind it may be written to.
(func $integer_text (param $value i64) (param $o i32) (result i32)
	(local $zeros i32) (local $high i64) (local $digits i64)
	;; The highest digits, from which the zeros in front are left out.
	(local.set $high (local.get $value))
	(if (i32.eqz (i64.lt_u (local.get $value) (i64.const 100000000))) (then
		(local.set $high (i64.div_u (local.get $value) (i64.const 100000000)))
		(if (i32.eqz (i64.lt_u (local.get $high) (i64.const 100000000))) (then
			(local.set $high (i64.div_u (local.get $high) (i64.const 100000000)))))))
	(local.set $digits (call $eight_digits (local.get $high)))
	(local.set $zeros (i32.and
		(i32.wrap_i64 (i64.ctz (i64.or (local.get $digits) (i64.const 0x0100000000000000))))
		(i32.const 56)))
	(i64.store (local.get $o) (i64.shr_u
		(i64.or (local.get $digits) (i64.const 0x3030303030303030))
		(i64.extend_i32_u (local.get $zeros))))
	(local.set $o (i32.add (local.get $o) (i32.sub (i32.const 8) (i32.shr_u (local.get $zeros) (i32.const 3)))))
	;; The others in groups of eight.
	(if (i32.eqz (i64.lt_u (local.get $value) (i64.const 100000000))) (then
		(if (i32.eqz (i64.lt_u (local.get $value) (i64.const 10000000000000000))) (then
			(local.set $value (i64.sub (local.get $value) (i64.mul (local.get $high) (i64.const 10000000000000000))))
			(local.set $high (i64.div_u (local.get $value) (i64.const 100000000)))
			(i64.store (local.get $o) (i64.or (call $eight_digits (local.get $high)) (i64.const 0x3030303030303030)))
			(local.set $o (i32.add (local.get $o) (i32.const 8)))))
		(local.set $value (i64.sub (local.get $value) (i64.mul (local.get $high) (i64.const 100000000))))
		(i64.store (local.get $o) (i64.or (call $eight_digits (local.get $value)) (i64.const 0x3030303030303030)))
		(local.set $o (i32.add (local.get $o) (i32.const 8)))))
	(local.get $o))

;; Writes $count integers of 64 bits as texts one behind the other to $o. The end of each goes to $ends, counted from the first $o, and
;; the last one is the result. Up to 8 bytes behind the output may be written to.
(func $integers_write (export "integers_write") (param $from i32) (param $count i32) (param $signed i32) (param $ends i32) (param $o i32) (result i32)
	(local $first i32) (local $last i32) (local $value i64)
	(local.set $first (local.get $o))
	(local.set $last (i32.add (local.get $from) (i32.shl (local.get $count) (i32.const 3))))
	(block $done
		(loop $next
			(br_if $done (i32.ge_u (local.get $from) (local.get $last)))
			(local.set $value (i64.load (local.get $from)))
			(if (i32.and (local.get $signed) (i32.wrap_i64 (i64.shr_u (local.get $value) (i64.const 63)))) (then
				(i32.store8 (local.get $o) (i32.const 45))
				(local.set $o (i32.add (local.get $o) (i32.const 1)))
				(local.set $value (i64.sub (i64.const 0) (local.get $value)))))
			(local.set $o (call $integer_text (local.get $value) (local.get $o)))
			(i32.store (local.get $ends) (i32.sub (local.get $o) (local.get $first)))
			(local.set $ends (i32.add (local.get $ends) (i32.const 4)))
			(local.set $from (i32.add (local.get $from) (i32.const 8)))
			(br $next)))
	(i32.sub (local.get $o) (local.get $first)))
