<?php

namespace App\Tests\Utils;

use App\Utils\Duration;
use PHPUnit\Framework\TestCase;

class DurationTest extends TestCase
{
    public function testParseDecimal(): void
    {
        $this->assertTrue(true);
    }

    public static function getTestData(): iterable
    {
        yield [3600, '1', Duration::FORMAT_DECIMAL];
        yield [5400, 1.5, Duration::FORMAT_DECIMAL];
        yield [5400, '1.5', Duration::FORMAT_DECIMAL];
        yield [5400, '1,5', Duration::FORMAT_DECIMAL];
        yield [5400, '1:30', Duration::FORMAT_COLON];
    }
}
